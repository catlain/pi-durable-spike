// 问用户通道 — durable 提问工具 ask_user（change durable-router-owner-worker §2a：任务 2.2）。
// 设计依据 design.md D4 + review Round 1 M1/M3/m4 处置：
// - 超时判定以 api.wake?.reason === "expired" 为准，不以 readSignal 返回值为据
//   （纯超时路径 readSignal 返回 undefined，expired memo 只在有人投递时才写）；
// - router 会话不 park（工具级 park 会让 router 会话一直忙、30 min 扫描循环停摆并堆积
//   followUp 队列）——只写问题记录并立即返回问题 id，等待由 router 常驻任务在任务级完成（§3.1）；
// - until 默认常量 24h（DEFAULT_QUESTION_TTL_MS，createQuestionExtension({ ttlMs }) 可覆盖）。
// 问题记录读写与状态迁移在 durable-ext/question-store.ts（任务 2.1），HTTP 端点在
// durable-ext/question-http.ts（任务 2.3）。
import { obj, str, type Schema } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { RouterDoc } from "./router.ts";
import {
	Answer,
	DEFAULT_QUESTION_TTL_MS,
	ensureQuestionRecord,
	getQuestion,
	markAnswered,
	markExpired,
	questionId,
} from "./question-store.ts";

// 答复信号 Answer 定义在 question-store.ts（§3a 挪入，避免与 router.ts 循环导入）；
// 本地 import + re-export：export { X } from 是纯转发、不引入本地绑定，工具执行体里还要用 Answer。
export { Answer };
// DEFAULT_QUESTION_TTL_MS 同上（§3b-2 挪入 question-store.ts，router 侧模块共用）：
// 本地要引用（createQuestionExtension），re-export 保持既有导出面不变。
export { DEFAULT_QUESTION_TTL_MS };

/**
 * router 会话调 ask_user 的改道指引：router 的提问只经 submit_ruling（decision: ask_user + question；design D17
 * 提交工具），由程序落盘并记分派映射，答复才有转交闭环。详见 askUser 内注释。
 */
export const ROUTER_ASK_REDIRECT =
	"[ask_user] router 会话不经本工具提问，本调用未落盘、不等待。请经 submit_ruling 工具提交裁决：decision: ask_user 与 question（可附 context）——由程序落盘并挂起分派，用户答复才会回到流程。";

/**
 * durable 提问工具（spec「提问工具与等待形态」）：
 * - owner / 子代理子会话等非周期会话：checkpoint 有 key（park 后醒来 / 恢复重放）先 readSignal——
 *   有值直接返回答复；无值且 api.wake?.reason === "expired" 判超时（置 expired、返回超时标记）；
 *   fresh call 写问题记录并返回 {kind:"sleep", signals, until} 进入工具级睡眠。
 * - router 会话（conversationId === RouterDoc.routerConversationId）：不 park、不落盘——只返回改道指引
 *   （ROUTER_ASK_REDIRECT，批 S 修订）；提问经 submit_ruling 提交（design D17），等待在 router 常驻任务的任务级。
 * - replay: "safe"：重放经「同 taskId + 同文案 open 记录复用」幂等，不重复落记录。
 */
function askUser(ttlMs: number) {
	// TParameters = Schema 形态（Tool.parameters: TParameters 即 schema 本体，ToolArgs = Static<TParameters>
	// 从 Schema 品牌提取强类型）；TDetails = never（本工具不产出 details）；原写法静态对象形态 + undefined
	// 分别不满足 ToolArgs 推导与 TDetails extends JsonValue 约束。
	return defineTool<Schema<{ question: string; context: string }>, never, { key: string }>({
		name: "ask_user",
		description:
			"向用户提出一个问题并等待答复（用户经 workbench 网页答复）。返回答复文本；超时（超过期限无人答复）返回超时标记。",
		parameters: obj({ question: str(), context: str() }),
		replay: "safe",
		async execute(args, api, ctx) {
			const routerDoc = await api.snapshot(RouterDoc, ctx);
			if (routerDoc?.routerConversationId !== undefined && routerDoc.routerConversationId === api.conversationId) {
				// 批 S 修订（run5 归档阶段实证）：router 会话调本工具不落盘、不等待，只返回改道指引——
				// router 的提问只经 submit_ruling（decision: ask_user + question）：程序落盘并记分派映射，
				// 答复才有转交闭环（reconcileQuestions 只转交有映射的问题）。run5 里 router 先调本工具
				// （问题 197:2）又在裁决 JSON 里问同一件事（197:3）：同一问题落两条，答 197:2 无人消费。
				// 「router 会话不 park」的约束不变（design D4 ②：工具级 park 会让 router 会话一直忙、扫描循环停摆）。
				return { output: [{ type: "text", text: ROUTER_ASK_REDIRECT }] };
			}
			let key: string;
			let until: number;
			if (api.checkpoint !== undefined && typeof api.checkpoint.key === "string") {
				// park 后醒来 / 崩溃恢复重放：key 从 checkpoint 取，不重新分配
				key = api.checkpoint.key;
				const record = await getQuestion(api, questionId(api.taskId, key), ctx);
				until = record?.until ?? api.now() + ttlMs;
			} else {
				const record = await ensureQuestionRecord(api, api.taskId, args, ttlMs, ctx);
				key = record.key;
				until = record.until;
			}
			const state = await api.readSignal(Answer, key, ctx);
			if (state?.kind === "value") {
				await markAnswered(api, questionId(api.taskId, key), { answer: state.value.answer, answeredAt: Date.now() }, ctx);
				return { output: [{ type: "text", text: state.value.answer }] };
			}
			// 超时判定以 wake.reason 为准，不以 readSignal 返回值为据（design D4 / review M1）
			if (api.wake?.reason === "expired") {
				await markExpired(api, questionId(api.taskId, key), ctx);
				return { output: [{ type: "text", text: "[ask_user] 超时：问题在期限内无人答复。" }] };
			}
			// fresh call 进入工具级睡眠；signal 唤醒但未读到值的异常窗口以原 until 继续 park
			// （若 until 已过，下一次唤醒按 expired 收敛）。
			return { kind: "sleep", signals: [Answer.key(key)], until, checkpoint: { key } };
		},
	});
}

/**
 * 问用户通道扩展工厂（spec「每条问题的 until SHALL 有默认值 24h（常量，可配置覆盖）」）：
 * 默认形态 QuestionExtension 用 DEFAULT_QUESTION_TTL_MS；测试 / 宿主可经 options.ttlMs 覆盖。
 */
export function createQuestionExtension(options: { readonly ttlMs?: number } = {}) {
	const ttlMs = options.ttlMs ?? DEFAULT_QUESTION_TTL_MS;
	return defineExtension({ name: "workbench-question", tools: [askUser(ttlMs)] });
}

/** 默认形态（workbench.ts registry.install 用）。 */
export const QuestionExtension = createQuestionExtension();
