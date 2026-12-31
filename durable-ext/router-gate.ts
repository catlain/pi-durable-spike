// gate phase 编排（change durable-router-owner-worker §3：任务 3.10，design D6 / D13；批 R1 任务 6.10
// 改造，design D15 ④：done 直接收口退役——done 请示与普通请示同走裁决流程，done 类优先处理；
// 批 R2 任务 6.11，design D15 ②③：stage_done(propose/apply) 走阶段命令触发——router 会话运行
// /opsx-review /opsx-verify /opsx-archive（router-stage-gate.ts），归档完成程序收口）。
// 取代 router-watch.ts 的周期盲复核（5.1 第二跑实证：owner 从不汇报、router 拿零新事实编推进指令，owner 还
// 把它当成用户指示）。router 只在 owner 给了新事实（请示）时才做判断：
// ① 答复生命周期对账与转交（router-relay.ts reconcileQuestions）：超时置 expired；已答复且分派挂 needs_user
//    的把用户答复投 owner、分派回 dispatched——提前唤醒的轮转也能转交；
// ② 逐条裁决 awaiting_gate 请示：done 类（kind: "done" 完成检查，approve 附提交计划 → 程序提交 → 收口核销，
//    router-done-gate.ts）优先——收口释放名额；stage_done(propose/apply) 类（阶段命令触发，批 R2 任务 6.11，
//    router-stage-gate.ts）随后；其余（blocked / needs_user，router-gate-resolve.ts）最后。单条裁决流程与
//    拆分见各实现体文件头。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { DispatchRecord } from "./dispatch-record.ts";
import { reconcilePrStates } from "./router-pr-reconcile.ts";
import { retryWorktreeCleanup } from "./router-pr-reset.ts";
import { realignRouterCwd } from "./router-cwd.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";
import { reconcileQuestions } from "./router-relay.ts";
import { resolveDoneGate } from "./router-done-gate.ts";
import { resolveStageGate } from "./router-gate-resolve.ts";
import { resolveStageCommandGate } from "./router-stage-gate.ts";

/**
 * gate phase 主体（router-loop.ts 的 gate handler 调用；推进 checkpoint 由调用方收尾）。
 * 接线缺失（doc.enabled 缺省 false / router 会话未接线）时只做 ① 的确定性部分。
 */
export async function runGatePhase(runtime: LoopRuntime, round: number, ctx: Context): Promise<void> {
	// ① 答复生命周期对账与转交（任务 3.5；任务 3.10 从 scan 起始挪入）
	await reconcileQuestions(runtime, round, ctx);
	// ② 逐条裁决 awaiting_gate 请示（done 类优先：收口释放名额，spec「gate 相位开头 SHALL 先处理 kind: done」）
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const conversationId = doc?.routerConversationId;
	if (doc?.enabled !== true || conversationId === undefined) return;
	const cwd = doc.cwd ?? DEFAULT_ROUTER_CWD;
	// ⓪ 崩溃兑底（批 D §3.6，design D4）：上一轮阶段命令 run 后崩溃可能把 router cwd 遗留在检出根——
	// gate 相位开头无条件校回扫描根（幂等 configure，configure 即写不读旧值）
	await realignRouterCwd(runtime, conversationId, ctx);
	// ⓪.5 PR 状态对账 + closed 分派清理重试（批 E §4.1 / §4.2，design D7 / D11）：提前唤醒（POST
	// /api/pr-check 投 PrCheck）的轮转直入 gate——先对账 awaiting_merge 分派（merged 登记 / CLOSED 打回），
	// 再处理请示裁决（下方 awaiting 筛选在本对账之后，顺序即 spec「先对账再处理请示」）
	await reconcilePrStates(runtime, round, ctx);
	await retryWorktreeCleanup(runtime, ctx);
	const awaiting = Object.entries(doc.dispatches).filter(
		([, record]) => record.status === "awaiting_gate" && record.reportSeq !== undefined,
	);
	if (awaiting.length === 0) return;
	// 快照时点的记录直接给实现体（seq 复核在 commit 内，重放 / 竞态安全）；done 排前
	const pending = awaiting
		.map(([file, record]) => ({ file, record }))
		.sort((a, b) => Number(b.record.gate?.kind === "done") - Number(a.record.gate?.kind === "done"));
	for (const { file, record } of pending) {
		await resolveDispatch(runtime, round, file, record, conversationId, cwd, ctx);
	}
}

/** 单条请示分发：done 走完成检查（提交 + 收口）；stage_done(propose/apply) 走阶段命令（批 R2 任务 6.11，
 *  design D15 ②③）；其余（stage_done 其他值 / blocked / needs_user）走通用裁决。 */
async function resolveDispatch(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conversationId: ConversationId,
	cwd: string,
	ctx: Context,
): Promise<void> {
	if (record.gate?.kind === "done") {
		await resolveDoneGate(runtime, round, file, record, conversationId, cwd, ctx);
	} else if (record.gate?.kind === "stage_done" && (record.gate.stage === "propose" || record.gate.stage === "apply")) {
		await resolveStageCommandGate(runtime, round, file, record, conversationId, ctx);
	} else {
		await resolveStageGate(runtime, round, file, record, conversationId, ctx);
	}
}
