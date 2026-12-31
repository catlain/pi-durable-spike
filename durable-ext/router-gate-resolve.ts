// gate phase 单条请示的裁决流程（change durable-router-owner-worker §3：任务 3.10，design D6 / D13；
// 批 R1 从 router-gate.ts 拆出——shepherd 200 行阈值：相位编排归 router-gate.ts，单条裁决流程归本文件，
// done 完成检查归 router-done-gate.ts；批 T 任务 6.20 改造，design D17「同类输出同批改」：裁决不再从
// 会话回答文本解析——router 会话在裁决 run 里经 submit_ruling 提交（工具内按标准校验合格写
// DispatchRecord.ruling），相位只读 doc（rulingFromDoc：seq 与「本轮」= doc.round 锚定，不符即拒绝消费）。
// 流程（stage_done / blocked / needs_user）：组装请示事实（gate-input.ts gateInput）→ 提交 router 会话
// （requestId `router:gate:<file>:<seq>:<round>`，带轮次防重试拿回旧结论）→ 等结算 → 读 doc 里的合格裁决
// → 无 / seq 或轮次不符：console.error + markAttempted 留待下次唤醒重试（有回答时 runtime.report）；
// ask_user 落问题 + 分派转 needs_user + 记待答映射（applyAskUserRuling，design D4 闭环）；approve / reject
// 投 owner（`router:ruling:<file>:<seq>`，投递与写回在 ruling-delivery.ts，批 R2 拆出）、分派回 dispatched。
// 顺序口径（与 router-relay 同构）：先投递后 commit——投递后 commit 前崩溃 → 重放再投被同 requestId 去重
// 兜底、commit 重做；反向顺序会丢投递。commit 内按 seq 复核前置状态（awaiting_gate && reportSeq === seq），
// 重放 / 竞态下不把裁决写到已变化的分派上；三分支处置在同一 commit 清空 record.ruling（防陈旧裁决重放）。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ensureGateWorktrees } from "./dispatch-worktree.ts";
import type { Ruling } from "./gate-contract.ts";
import { describeGate, gateInput } from "./gate-input.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";
import { askRouterQuestionInTx } from "./router-relay.ts";
import { deliverRuling } from "./ruling-delivery.ts";

/**
 * 提交裁决请求并等结算（router-gate-resolve / router-done-gate / router-stage-gate 共用形态）。
 * design D17：裁决载体 = router 会话在本 run 里经 submit_ruling 工具提交的 doc.ruling；本函数只负责
 * 把请示输入交给 router 会话并等结算，返回是否有回答条目（answered，供「有回答但未提交合格裁决」的
 * 留痕分流）。requestId 带轮次（design D13 ③）：同 seq 的重试若复用旧 requestId，会原样拿回上一次已
 * 结算的提交（未提交合格裁决的 run），重试永远失败；带轮次后每个轮转是一次新的裁决 run，同一轮转内的
 * 崩溃重放仍被去重兜底。
 */
export async function requestRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	record: DispatchRecord,
	conversationId: ConversationId,
	ctx: Context,
): Promise<boolean> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle === undefined) return false;
	// 补建兜底（任务 2.5，design D3：git IO 在 commit 外，Design Note §7）——请示文本岛名扫描，命中缺检出
	// 的岛仓即补建；新增记录随请示轮次同 seq 复核落盘（收口清理消费）；未命中 / 无缺 / 失败留痕不附加。
	const ensured = await ensureGateWorktrees(file, record, runtime);
	if (ensured.worktrees !== undefined) {
		await runtime.commit(
			async (tx) => {
				const d = await tx.doc(RouterDoc);
				const current = d.dispatches[file];
				if (current !== undefined && current.reportSeq === seq) current.worktrees = ensured.worktrees;
				return undefined;
			},
			ctx,
		);
	}
	const submission = await handle.submit(
		{
			type: "input",
			content: ensured.note !== undefined ? `${gateInput(round, file, record)}\n${ensured.note}` : gateInput(round, file, record),
			requestId: `router:gate:${file}:${seq}:${round}`,
			whenBusy: "followUp",
		},
		ctx,
	);
	const settled = await submission.wait(ctx);
	return "answer" in settled;
}

/**
 * 读取 router 已提交且锚定本次请示的裁决（gate / done / stage 相位共用；design D17 ⑤）：
 * doc.dispatches[file].ruling 不存在、或 ruling.seq !== seq、或 ruling.round !== 本轮（「本轮」= doc.round，
 * 与 6.18 的 scanSubmission 口径一致）→ undefined，由调用方 console.error + markAttempted 留待下次唤醒重试。
 */
export async function rulingFromDoc(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	ctx: Context,
): Promise<Ruling | undefined> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const ruling = doc?.dispatches[file]?.ruling;
	if (ruling === undefined || ruling.seq !== seq || ruling.round !== (doc?.round ?? 0)) return undefined;
	return ruling;
}

/** 裁决未能落地（router 未提交合格裁决）时的处置：console.error 显式留痕 + 记 gateAttemptedSeq
 * （sleeping signals 不再列该请示的 key）；有回答（answered）时 runtime.report 进任务留痕。 */
export async function reportMissingRuling(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	answered: boolean,
	ctx: Context,
): Promise<void> {
	console.error(`[router] 条目 ${file} 请示 #${seq}：router 未提交合格裁决（doc 无本轮 ruling），留待下次唤醒重试`);
	await markAttempted(runtime, file, seq, ctx);
	if (answered) {
		runtime.report(new Error(`router 对条目 ${file} 请示 #${seq} 未提交合格裁决（doc 无本轮 ruling），不投 owner，留待下次唤醒重试`));
	}
}

/** 裁决未能落地时记 gateAttemptedSeq：sleeping signals 不再列该请示的 key。 */
export async function markAttempted(runtime: LoopRuntime, file: string, seq: number, ctx: Context): Promise<void> {
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current !== undefined && current.reportSeq === seq) current.gateAttemptedSeq = seq;
			return undefined;
		},
		ctx,
	);
}

/**
 * ask_user 裁决的落地（stage / done 两类请示共用）：落问题 + 分派转 needs_user + 记待答映射
 * （答复经 reconcileQuestions 转交 owner，design D4）。处置完成在同一 commit 清空 record.ruling
 * （design D17：防陈旧裁决被重放；裁决理由经 note 与落盘问题留痕）。
 */
export async function applyAskUserRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	ruling: Ruling,
	ctx: Context,
): Promise<void> {
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_gate" || current.reportSeq !== seq) {
				return undefined;
			}
			current.status = "needs_user";
			current.gateAttemptedSeq = seq;
			delete current.ruling;
			current.note = ruling.reason;
			if (d.routerTaskId !== undefined) {
				const asked = await askRouterQuestionInTx(
					tx,
					d.routerTaskId,
					{
						question:
							ruling.question ??
							`条目 ${file}：owner 请示「${describeGate(current.gate)}」，router 判不了——${ruling.reason}。请给方向。`,
						context: `router 第 ${round} 轮阶段裁决（条目 ${file}，请示 #${seq}）：${ruling.reason}`,
					},
					runtime.now(),
				);
				current.questionId = asked.id;
			}
			return undefined;
		},
		ctx,
	);
}

/**
 * 单条普通请示（stage_done / blocked / needs_user）的裁决流程（router-gate.ts 相位编排逐条调用）。
 * 有合格裁决：ask_user → applyAskUserRuling；approve / reject → 投 owner、分派回 dispatched（deliverRuling
 * 的同一 commit 清空 ruling）。无（未提交 / 被拒 / seq 或轮次不符）：reportMissingRuling 留痕不投。
 */
export async function resolveStageGate(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conversationId: ConversationId,
	ctx: Context,
): Promise<void> {
	const seq = record.reportSeq;
	if (seq === undefined) return;
	const answered = await requestRuling(runtime, round, file, seq, record, conversationId, ctx);
	const ruling = await rulingFromDoc(runtime, file, seq, ctx);
	if (ruling === undefined) {
		await reportMissingRuling(runtime, file, seq, answered, ctx);
		return;
	}
	if (ruling.decision === "ask_user") {
		await applyAskUserRuling(runtime, round, file, seq, ruling, ctx);
		return;
	}
	await deliverRuling(runtime, round, file, seq, record.ownerConversationId, ruling, undefined, ctx);
}
