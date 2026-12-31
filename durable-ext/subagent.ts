// 与 pi 同义的 subagent 工具（change durable-router-owner-worker 任务 6.7，design D14 ③；取代
// dispatch_worker / worker_status / WorkerReporter / WorkerDoc 的 worker 形态）。
// - agent 发现与 frontmatter 解析复用 @pi-atelier/shared-utils/agents（discoverAgents / loadAgentDef /
//   AgentDef，ADR-0096 同源，SHALL NOT 重写；导出面是 TS 源，spike 跑裸 node → 经 agents-engine.js
//   照搬引擎）。发现顺序 .pi/agents/ → ~/.pi/agent/agents/ → ~/.agents/agents/（first-found-wins），
//   cwd = 父会话 agent 的 cwd。frontmatter（name / description / tools）+ 正文 = 子会话 instructions。
// - 子会话 = 独立 conversation（per-call background anchor 拥有，spec「owner / 子会话 ownership 经
//   background anchor」）：api.createTask(Anchor, null, { conversation-owned + background: true, key }) 的
//   key 幂等（重启重放返回同一 anchor）+ tx.scanConversations({ ownerTaskId: anchor }) 找回同一子会话，
//   不重建（README :946 同款扫描）。模型 = RouterDoc.model（D9 三层统一，ensureRouterSession 写入 =
//   workbench DEFAULT_MODEL；缺省不配）；cwd / extensions 同父（README :513：task-owned conversation
//   起始为父会话 agent 副本）；tools 按 frontmatter 白名单裁剪（父会话 resolved tools 过滤，AgentChange
//   tools 整体替换形态）。SHALL NOT 暴露 model 参数（簇级纪律）。
// - 同步语义（README :435 / :261）：submit 带 notify: { taskId: api.taskId, key: "answered" }，park 在
//   SubmissionSettled.key("answered")，子会话结算记录（最终答复文本）即工具结果。timeoutMs 经 park 的
//   until 实现（与 ask_user 同形），醒来按 api.wake?.reason === "expired" 判超时，SHALL NOT 另造计时器。
// - 崩溃重放安全（replay: "safe"）：park 已落盘则重启不重跑工具代码；park 前崩溃重跑时 anchor key +
//   子会话扫描 + requestId 去重（conversation 作用域）找回同一 anchor / 子会话 / submission，不重复建
//   会话、不重复投任务书。requestId 基座用子会话 id（key 幂等保证跨重放稳定）。
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	SubmissionSettled,
	configure,
	defineExtension,
	defineTool,
	type ConversationId,
	type EntryId,
	type ModelRef,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, num, str, type Schema } from "@earendil-works/pi-schema";
import type { AgentDef } from "@pi-atelier/shared-utils/agents";
import { Anchor } from "./anchor.ts";
import { loadAgentDef } from "./agents-engine.js";
import { reportToRouter } from "./owner-report.ts";
import { RouterDoc } from "./router-doc.ts";

/** assistant 回答的纯文本拼接（WorkerReporter textOf 同构）。 */
function textOf(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/**
 * durable subagent 工具（spec「与 pi 同义的 subagent 工具」：按 agent 定义派子代理并同步返回）。
 * replay: "safe"：重放经 anchor key + 子会话扫描 + requestId 去重找回同一对象；已 park 的调用重启不重跑。
 */
const subagentTool = defineTool<
	Schema<{ name: string; task: string; timeoutMs?: number }>,
	never,
	{ conversationId: ConversationId }
>({
	name: "subagent",
	description:
		"按 agent 定义派一个子代理执行任务并同步等它的最终答复（独立上下文，往返不进入你的 transcript）。name 是 ~/.pi/agent/agents/ 等目录下的定义名；task 是完整任务书。可传 timeoutMs 限制等待时长（超时返回超时标记，子代理仍在后台运行）。",
	parameters: obj({ name: str(), task: str(), timeoutMs: opt(num()) }),
	replay: "safe",
	async execute(args, api, ctx) {
		// ── park 后醒来 / 崩溃恢复重放：checkpoint 携带子会话 id，不再派发 ──
		const checkpoint = api.checkpoint;
		if (checkpoint !== undefined && typeof checkpoint.conversationId === "number") {
			const state = await api.readSignal(SubmissionSettled, "answered", ctx);
			if (state?.kind === "value") {
				const settled = state.value;
				if ("answer" in settled && settled.status === "done") {
					// api 无 entry 直读：经 commit 的 tx 读 answer 条目（WorkerReporter 同款模式）
					const text = await api.commit(async (tx) => {
						const entry = await tx.entry(AssistantEntry, settled.answer as EntryId);
						return entry === undefined ? undefined : textOf(entry.model?.[0] as AssistantMessage | undefined);
					}, ctx);
					return { output: [{ type: "text", text: text ?? `[subagent ${args.name}] 结算记录缺答复条目。` }] };
				}
				const reason = "reason" in settled ? String(settled.reason) : "unknown";
				return { output: [{ type: "text", text: `[subagent ${args.name}] 子会话未正常结算（${reason}）。` }] };
			}
			// 超时判定以 wake.reason 为准，不以 readSignal 返回值为据（ask_user 同形；纯超时路径返回 undefined）
			if (api.wake?.reason === "expired") {
				return {
					output: [{ type: "text", text: `[subagent ${args.name}] 超时：期限内未等到子会话结算（子会话仍在后台运行，可用后续输入跟进）。` }],
				};
			}
			// signal 唤醒但未读到值的异常窗口：以新 until 继续 park（until 已过则下一次按 expired 收敛）
			return {
				kind: "sleep",
				signals: [SubmissionSettled.key("answered")],
				...(args.timeoutMs !== undefined ? { until: api.now() + args.timeoutMs } : {}),
				checkpoint,
			};
		}

		// ── fresh call：解析定义 → 建 anchor + 子会话 → 投任务书 → park ──
		const parent = await api.agent(ctx);
		const def: AgentDef | null = loadAgentDef(args.name, parent.cwd);
		if (def === null) {
			return {
				output: [{ type: "text", text: `subagent 派发失败：没有名为 ${args.name} 的 agent 定义（项目 .pi/agents/ → ~/.pi/agent/agents/ → ~/.agents/agents/ 三级查找均未命中）。` }],
			};
		}
		// 工具白名单（frontmatter tools，缺省 read/grep/find/ls——shared-utils parseAgentFile 已填默认值）
		const allowedTools: ToolRegistration[] = parent.tools.filter((tool) => def.tools.includes(tool.name));
		if (allowedTools.length === 0) {
			return {
				output: [{ type: "text", text: `subagent 派发失败：agent ${args.name} 的 tools 白名单（${def.tools.join(", ")}）在当前会话可用工具中一个都匹配不上。` }],
			};
		}
		const timeoutMs = args.timeoutMs !== undefined && args.timeoutMs > 0 ? args.timeoutMs : undefined;
		// 三层会话统一模型（design D9）：doc.model 由 ensureRouterSession 写入；缺省不配（用宿主默认）。
		// snapshot / createTask 须在 commit 外（回调内只能用 tx——api 级操作会排队在回调持有的 line 上
		// 永不 resolve）。anchor 先行独立 commit：key 幂等（重放返回同一任务）；中间 crash 只留孤儿
		// anchor（terminal 纯 ownership 标记，无副作用），子会话 commit 的扫描复用保证不重建。
		const routerDoc = await api.snapshot(RouterDoc, ctx);
		const model: ModelRef | undefined = routerDoc?.model;
		const anchor = await api.createTask(Anchor, null, {
			ownership: { kind: "conversation" },
			background: true,
			key: `subagent:${api.taskId}`,
		}, ctx);
		// 子会话 commit：扫描复用（重放 / 崩溃恢复不重建，README :946 同款）+ configure（任务书前生效）
		const childId = await api.commit(async (tx) => {
			const existing = (await tx.scanConversations({ ownerTaskId: anchor }, 1)).items[0];
			if (existing !== undefined) return existing.id;
			const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
			// configure 在提交任务书之前：change 从子会话第一个请求起生效（README「a change applies from
			// the next request」）。strict JSON：model 可选字段条件展开（undefined 值被拒）。
			await configure(tx, child.id, {
				...(model !== undefined ? { model } : {}),
				instructions: def.systemPrompt,
				tools: allowedTools,
			});
			return child.id;
		}, ctx);
		const child = await api.conversation(childId, ctx);
		if (child === undefined) {
			return { output: [{ type: "text", text: `subagent 派发失败：子会话 ${childId} 不存在。` }] };
		}
		// requestId 按 conversation 作用域去重：重放同 requestId 拿回既有 submission，不重复投任务书；
		// notify 把结算记录（SubmissionSettled）投给本工具任务，key "answered"
		await child.submit(
			{
				type: "input",
				content: args.task,
				requestId: `subagent:${childId}`,
				notify: { taskId: api.taskId, key: "answered" },
			},
			ctx,
		);
		// 工具级睡眠（ask_user 同形）：SubmissionSettled 到达即醒；timeoutMs 经 park 的 until 实现。
		// checkpoint 携带子会话 id（strict JSON：键必有值）。
		return {
			kind: "sleep",
			signals: [SubmissionSettled.key("answered")],
			...(timeoutMs !== undefined ? { until: api.now() + timeoutMs } : {}),
			checkpoint: { conversationId: childId },
		};
	},
});

/**
 * durable subagent 扩展（子代理派发执行面：subagent 工具 + Anchor 任务面）。router 会话也持有本扩展
 * （批 R2 任务 6.11，design D15 ②：review / verify / archive 的审查子代理由 router 经 subagent 派）。
 */
export const SubagentExtension = defineExtension({
	name: "workbench-subagent",
	tasks: [Anchor],
	tools: [subagentTool],
});

/**
 * owner 回报写侧扩展（批 R2 任务 6.11 从 SubagentExtension 拆出——两者挂载边界从此分叉：
 * router 调度面 remove 本扩展（report_to_router 是 owner 回报 router 的写侧，router 不自报），
 * owner 执行面 add；subagent 派发面 router 与 owner 都持有）。扩展名 workbench-owner-report。
 */
export const OwnerReportExtension = defineExtension({
	name: "workbench-owner-report",
	tools: [reportToRouter],
});
