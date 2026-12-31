// 问用户挂起与答复转交（change durable-router-owner-worker §3b-2：任务 3.5，批 G）。
// spec durable-router-orchestration「判断不了或与既往决策冲突时问用户，答复到达后通知 owner」：
// - 程序侧落盘问题（gate 相位裁决 ask_user 时触发，任务 3.10 / design D13）：askRouterQuestion——router 会话
//   不 park，等待由 router 常驻任务的任务级 sleeping（signals 含 Answer.key）承担（design D4 ②形态）；
// - 答复生命周期对账（gate 相位起始；任务 3.10 从 scan 起始挪入，提前唤醒的轮转也能转交）：reconcileQuestions——
//   ① 超时未答（open && now >= until）→ expired，分派保持挂起、不向 owner 发自拟指令
//    （spec 场景「超时未答不擅自决策」）；
//   ② 已答复（answered）且分派记录了待答映射（questionId）→ 把答复转交 owner
//     （requestId `router:relay:<questionId>`，design D8；转交后分派回 dispatched 重新进入
//     dispatched 等 owner 下一次请示，spec 场景「答复到达转交 owner」）。
// 事实源口径：状态 doc 是唯一事实源（design D8 / D10）——转交以 QuestionsDoc.answered 记录为据，
// signal 只负责唤醒；超时判定用 durable 时钟（runtime.now()，手动钟可测）而非宿主 Date.now()。
// 为什么不复用 ensureQuestionRecord：TaskRuntime.commit 的回调返回值是 NextTaskState（会被落盘为
// 任务状态），与 ToolExecutionApi.commit<T>（返回值即 commit 返回值）签名不兼容——本模块用
// 外部变量收集返回值、commit 回调显式 return undefined（前序批已实证的 durable API 形态）。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import { DEFAULT_QUESTION_TTL_MS, QuestionsDoc, questionId } from "./question-store.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";

/** 程序侧落盘问题的入参（gate 相位裁决 ask_user 时产生；文案与上下文由调用方组装）。 */
export type RouterQuestionInput = {
	readonly question: string;
	readonly context: string;
};

/**
 * tx 形态的问题落盘（供「同一 commit 内置分派状态 + 落盘问题」的调用方用，router-gate ask_user 裁决）：
 * 幂等与 key 分配口径同 askRouterQuestion；now 由调用方传（durable 时钟，手动钟可测）。
 */
export async function askRouterQuestionInTx(
	tx: Tx,
	taskId: TaskId,
	args: RouterQuestionInput,
	now: number,
	ttlMs: number = DEFAULT_QUESTION_TTL_MS,
): Promise<{ id: string; key: string; until: number }> {
	const doc = await tx.doc(QuestionsDoc);
	for (const record of Object.values(doc.questions)) {
		if (record.taskId === taskId && record.status === "open" && record.question === args.question) {
			return { id: record.id, key: record.key, until: record.until };
		}
	}
	const key = String(Object.keys(doc.questions).length + 1);
	const id = questionId(taskId, key);
	const until = now + ttlMs;
	doc.questions[id] = {
		id,
		taskId,
		key,
		question: args.question,
		context: args.context,
		askedAt: now,
		until,
		status: "open",
	};
	return { id, key, until };
}

/**
 * router 侧问用户通道落盘（任务 3.5：独立 commit 形态，供需单发落盘的调用方用）。
 * 幂等：同 taskId + 同文案的 open 记录复用（重放安全，ask_user 工具同款口径）；
 * key 分配 = doc 内递增序号；until = durable 时钟 now + ttlMs（缺省 24h）。
 * 返回 { id, key, until }（外部变量收集——commit 回调返回值语义是 NextTaskState，见文件头）。
 */
export async function askRouterQuestion(
	runtime: LoopRuntime,
	taskId: TaskId,
	args: RouterQuestionInput,
	ctx: Context,
	ttlMs: number = DEFAULT_QUESTION_TTL_MS,
): Promise<{ id: string; key: string; until: number }> {
	let result: { id: string; key: string; until: number } | undefined;
	await runtime.commit(async (tx) => {
		result = await askRouterQuestionInTx(tx, taskId, args, runtime.now(), ttlMs);
		return undefined;
	}, ctx);
	return result!;
}

/**
 * 已答复且尚未转交 owner 的问题条数（分派仍 needs_user 且待答映射命中）——router-loop 入睡前复核用：
 * 答复落在 gate 相位之后时信号 memo 唤不醒下一次 sleeping，靠复核折回 gate 转交。
 */
export async function pendingRelayCount(runtime: LoopRuntime, ctx: Context): Promise<number> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const questions = await runtime.snapshot(QuestionsDoc, ctx);
	return Object.values(questions?.questions ?? {}).filter(
		(record) =>
			record.status === "answered" &&
			Object.values(doc?.dispatches ?? {}).some(
				(candidate) => candidate.questionId === record.id && candidate.status === "needs_user",
			),
	).length;
}

/**
 * 答复生命周期对账（任务 3.5；router-gate.ts runGatePhase 起始调用——任务 3.10 从 scan 起始挪入）。
 * ① 超时对账：open && durable 时钟已过 until → expired（分派不动——「超时未答不擅自决策」）；
 * ② 转交：answered && 分派记录 questionId 映射且分派仍挂起（needs_user）→ 向 owner 提交答复
 *    输入（requestId `router:relay:<questionId>`，同问题只转交一次：转交成功分派回 dispatched、
 *    不再命中清单；崩溃窗口由 requestId 按 conversation 去重兜底），分派回 dispatched。
 * 无映射（如 owner 侧 ask_user 的工具级问题）不转交——「相关 owner」由待答映射确定。
 * 顺序与 router-gate 裁决投递同构：先投递后 commit（投递后 commit 前崩溃 → 重放再投被 requestId 去重
 * 静默返回首次提交，commit 重做；反向顺序会丢失投递——commit 先落则重放不再命中清单）。
 */
export async function reconcileQuestions(runtime: LoopRuntime, round: number, ctx: Context): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const questions = await runtime.snapshot(QuestionsDoc, ctx);
	const all = Object.values(questions?.questions ?? {});
	const now = runtime.now();
	// ① 超时清单（只置问题状态；分派保持挂起）
	const expiredIds = all.filter((record) => record.status === "open" && now >= record.until).map((record) => record.id);
	// ② 转交清单：answered + 分派待答映射命中且分派挂起
	const relays: {
		questionId: string;
		ownerConversationId: ConversationId;
		question: string;
		context: string;
		answer: string;
	}[] = [];
	for (const record of all) {
		if (record.status !== "answered" || record.answer === undefined) continue;
		const dispatch = Object.values(doc?.dispatches ?? {}).find(
			(candidate) => candidate.questionId === record.id && candidate.status === "needs_user",
		);
		if (dispatch === undefined) continue;
		relays.push({
			questionId: record.id,
			ownerConversationId: dispatch.ownerConversationId,
			question: record.question,
			context: record.context,
			answer: record.answer,
		});
	}
	if (expiredIds.length === 0 && relays.length === 0) return;
	// 投递转交（requestId 不带轮次——同一问题只转交一次，天然幂等，design D8）
	for (const relay of relays) {
		const owner = await runtime.conversation(relay.ownerConversationId, ctx);
		if (owner === undefined) continue;
		await owner.submit(
			{
				type: "input",
				content: [
					`【用户答复转交 · 第 ${round} 轮】你此前经 router 向用户提出的问题已有答复，请基于答复继续推进。`,
					`问题：${relay.question}`,
					`背景：${relay.context}`, 
					`答复：${relay.answer}`,
				].join("\n"),
				requestId: `router:relay:${relay.questionId}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	}
	// 同一 commit：超时置 expired + 转交过的分派回 dispatched（line 内复核各自前置状态，幂等）
	await runtime.commit(async (tx) => {
		const qd = await tx.doc(QuestionsDoc);
		for (const id of expiredIds) {
			const record = qd.questions[id];
			if (record === undefined || record.status !== "open") continue;
			record.status = "expired";
		}
		const d = await tx.doc(RouterDoc);
		for (const relay of relays) {
			const dispatch = Object.values(d.dispatches).find(
				(candidate) => candidate.questionId === relay.questionId && candidate.status === "needs_user",
			);
			if (dispatch === undefined) continue;
			dispatch.status = "dispatched";
		}
		return undefined;
	}, ctx);
}
