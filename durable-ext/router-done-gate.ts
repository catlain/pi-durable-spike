// done 完成检查的裁决、提交与 PR（change durable-router-owner-worker 批 R1 任务 6.10，design D15 ④⑤；
// 批 T 任务 6.20 改造，design D17：完成检查结论经 submit_ruling 提交、本相位经 rulingFromDoc 只读 doc；
// durable-router-pr-gate 批 D §3.4，design D5 / D6：approve 改走 PR 门禁——提交（经守卫）→ push 工作分支
// → 提 PR → 分派置 awaiting_merge，不再 closeApprovedDispatch 收口核销；合并后收口归对账（批 F §5））。
// owner 回报 done = kind: "done" 的请示（awaiting_gate，owner-report.ts 写侧）；本文件在 gate 相位对这类
// 请示向 router 会话提交完成检查请求（router 核对产物：看 diff / 跑验证 / 必要时派 pv-reviewer 单册）：
// - reject：理由投回 owner（补正后再次回报 done）、分派保持 awaiting_gate；
// - ask_user：applyAskUserRuling（与普通请示共用，design D4 闭环）；
// - approve：publisher（gate-publish.ts 注入接缝，生产 = executeCommitAndPrs：提交 + push + 提 PR）→
//   成功 = 同一 commit 写 prs[] + 置 awaiting_merge + 清空 ruling（不收口不核销）；失败（提交 / push /
//   gh、含守卫拦截、路径非法、超时）→ 分派保持 awaiting_gate、失败输出全文投回 router 会话重新出计划
//   （不自动绕过守卫），记 gateAttemptedSeq——重试留给下一周期轮转（requestId 带轮次）。
// 顺序口径：reject / 失败投回先投递后 commit（投递后 commit 前崩溃 → 重放再投被同 requestId 去重兜底）；
// 成功路径 publisher 先执行后 commit（commit 前崩溃重放，提交层与 PR 层幂等，批 C 口径）。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { resolve } from "node:path";
import { rulingInput } from "./gate-input.ts";
import { commitAndPrsInputOf, publishAndMarkAwaitingMerge, rerouteCommitFailure } from "./gate-publish.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";
import { applyAskUserRuling, markAttempted, reportMissingRuling, requestRuling, rulingFromDoc } from "./router-gate-resolve.ts";

/**
 * 允许根：扫描根（doc.cwd，缺省簇根）上跳两级——生产环境 = ~/.pi/agent（覆盖外层仓与各岛仓）；
 * 不用 homedir() 推导：测试的 vi.mock("node:os") 重定向 homedir 会连带改变允许根，破坏提交测试隔离。
 */
function allowRootOf(cwd: string): string {
	return resolve(cwd, "..", "..");
}

/**
 * 单条 done 请示的完成检查流程（router-gate.ts 相位编排逐条调用）：
 * approve → publisher（提交 + push + 提 PR，IO 在 commit 外）→ 成功同一 commit 写 prs[] + 置 awaiting_merge
 * （不收口不核销，合并后收口归对账批 F §5）；reject → 投回 owner；提交失败 / 无计划 → 投回 router 重出计划。
 */
export async function resolveDoneGate(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conversationId: ConversationId,
	cwd: string,
	ctx: Context,
): Promise<void> {
	const seq = record.reportSeq;
	if (seq === undefined) return;
	const answered = await requestRuling(runtime, round, file, seq, record, conversationId, ctx);
	const ruling = await rulingFromDoc(runtime, file, seq, ctx);
	if (ruling === undefined) {
		// router 未提交合格裁决（未调 submit_ruling / 被拒 / seq 或轮次不符）：留痕不投，留待下次唤醒重试
		await reportMissingRuling(runtime, file, seq, answered, ctx);
		return;
	}
	if (ruling.decision === "ask_user") {
		await applyAskUserRuling(runtime, round, file, seq, ruling, ctx);
		return;
	}
	if (ruling.decision === "reject") {
		// reject：理由投回 owner（补正后再次回报 done），分派保持 awaiting_gate（spec「owner 报完成则检查
		// 产物、提交并收口核销」Scenario）；先投递后 commit，重放由 requestId 去重兜底
		const owner = await runtime.conversation(record.ownerConversationId, ctx);
		if (owner !== undefined) {
			await owner.submit(
				{
					type: "input",
					content: rulingInput(file, ruling, "done"),
					requestId: `router:ruling:${file}:${seq}`,
					whenBusy: "followUp",
				},
				ctx,
			);
		}
		await runtime.commit(
			async (tx) => {
				const d = await tx.doc(RouterDoc);
				const current = d.dispatches[file];
				if (current === undefined || current.status !== "awaiting_gate" || current.reportSeq !== seq) {
					return undefined;
				}
				// 保持 awaiting_gate：owner 补正后的再次回报（新 seq）才有新的裁决；处置完成清空待处置裁决
				//（design D17：防陈旧裁决被重放，裁决理由经 note 留痕）
				current.gateAttemptedSeq = seq;
				delete current.ruling;
				current.note = ruling.reason;
				return undefined;
			},
			ctx,
		);
		return;
	}
	// approve：执行提交计划（无计划按提交失败处置——无法提 PR，投回 router 重出计划；防御态，
	// validateRuling 已在工具层拦截 done approve 缺 commit）
	if (ruling.commit === undefined) {
		await rerouteCommitFailure(
			runtime,
			round,
			file,
			seq,
			conversationId,
			"完成检查",
			undefined,
			"approve 未附提交计划（commit 字段缺失）——无法执行提交与提 PR。请核对产物后重新裁决：approve 附新的提交计划（commit.files 只列本条目产物绝对路径），或 reject 说明原因。",
			ctx,
		);
		return;
	}
	// 提交 → push 分支 → 提 PR（publisher，IO 在 commit 外）→ 成功同一 commit 写 prs[] + 置 awaiting_merge
	// + 清空待处置裁决（design D6 / D17；不收口不核销——合并后收口归对账，批 F §5）
	const result = await publishAndMarkAwaitingMerge(
		runtime,
		file,
		seq,
		round,
		commitAndPrsInputOf(record, file, ruling.commit),
		ctx,
		{ allowRoot: allowRootOf(cwd) },
	);
	if (!result.ok) {
		await rerouteCommitFailure(runtime, round, file, seq, conversationId, "完成检查", ruling.commit, result.text, ctx);
	}
}
