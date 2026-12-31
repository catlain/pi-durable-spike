// done 完成检查的裁决、提交执行与收口（change durable-router-owner-worker 批 R1 任务 6.10，design D15 ④⑤；
// 批 T 任务 6.20 改造，design D17「同类输出同批改」：完成检查结论不再从会话回答文本解析——router 会话在
// 裁决 run 里经 submit_ruling 提交（工具内校验合格写 DispatchRecord.ruling，approve 必附提交计划），
// 本相位经 rulingFromDoc 只读 doc；处置完成在同一 commit 清空 record.ruling）。
// owner 回报 done = kind: "done" 的请示（awaiting_gate，owner-report.ts 写侧）；本文件在 gate 相位对这类
// 请示向 router 会话提交完成检查请求（router 核对产物：看 diff / 跑验证 / 必要时派 pv-reviewer 单册）：
// - reject：理由投回 owner（补正后再次回报 done）、分派保持 awaiting_gate；
// - ask_user：applyAskUserRuling（与普通请示共用，design D4 闭环）；
// - approve：程序执行提交（router-commit.ts：按文件所在仓定位、经提交守卫钩子、不 push）→ 成功后收口
//   （closeApprovedDispatch：分派 closed + 核销挂账条目 + closeNote）；提交失败（含守卫拦截、路径非法、
//   超时）→ 分派保持 awaiting_gate、失败输出全文投回 router 会话重新出计划（不自动绕过守卫），记
//   gateAttemptedSeq——重试留给下一周期轮转（requestId 带轮次，不会被去重拿回旧结论）。
// 顺序口径：先投递后 commit（投递后 commit 前崩溃 → 重放再投被同 requestId 去重兜底）；收口实现体
//（closeApprovedDispatch）内部先核销后 commit（重放空操作，批 O 口径保留）。
// 顺序口径：先投递后 commit（投递后 commit 前崩溃 → 重放再投被同 requestId 去重兜底）；收口实现体
// （closeApprovedDispatch）内部先核销后 commit（重放空操作，批 O 口径保留）。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { resolve } from "node:path";
import { rulingInput } from "./gate-input.ts";
import { executeCommitPlan } from "./router-commit.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";
import { closeApprovedDispatch } from "./router-close.ts";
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
 * approve + 提交成功 → 收口核销；reject → 投回 owner；提交失败 / 无计划 → 投回 router 重出计划。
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
	// approve：执行提交计划（无计划按提交失败处置——无法收口，投回 router 重出计划）
	if (ruling.commit === undefined) {
		await rerouteCommitFailure(
			runtime,
			round,
			file,
			seq,
			conversationId,
			undefined,
			"approve 未附提交计划（commit 字段缺失）——无法执行收口提交。请核对产物后重新裁决：approve 附新的提交计划（commit.files 只列本条目产物绝对路径），或 reject 说明原因。",
			ctx,
		);
		return;
	}
	const execution = await executeCommitPlan(ruling.commit, { allowRoot: allowRootOf(cwd) });
	if (!execution.ok) {
		await rerouteCommitFailure(runtime, round, file, seq, conversationId, ruling.commit, execution.text, ctx);
		return;
	}
	// 提交成功：收口（分派 closed + 核销挂账条目 + closeNote）+ 提交留痕 + 清空待处置裁决（同一 commit 写入，
	// design D17：处置完成即清空，防陈旧裁决被重放；note 保持 owner 回报摘要——批 O 口径：回报摘要仍可复核，
	// 裁决理由已在投递文本与 note）。
	await closeApprovedDispatch(runtime, file, seq, ctx, (current) => {
		current.gateAttemptedSeq = seq;
		delete current.ruling;
		current.commit = {
			files: [...ruling.commit!.files],
			message: ruling.commit!.message,
			result: execution.text,
			round,
		};
	});
}

/** 提交失败 / 无计划的处置：失败输出全文投回 router 会话重新出计划 + 分派保持 awaiting_gate 留痕。 */
async function rerouteCommitFailure(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	conversationId: ConversationId,
	plan: { readonly files: readonly string[]; readonly message: string } | undefined,
	reason: string,
	ctx: Context,
): Promise<void> {
	// 先投递后 commit（投递后 commit 前崩溃 → 重放再投被 requestId 去重兜底；requestId 带轮次 + seq）
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle !== undefined) {
		await handle.submit(
			{
				type: "input",
				content: [
					`【提交失败 · 第 ${round} 轮】条目 ${file} 的完成检查已 approve，但提交计划执行失败（分派保持待裁决，下一轮转将重新处理本请示）。`,
					`失败原因与完整输出（守卫的 guard: 行在其最前面）：`,
					reason,
					"",
					"请核对产物后重新裁决（ approve 附修正后的提交计划：files 只列本条目产物的绝对路径、排除他方在途改动；或 reject 说明原因）。不要绕过提交守卫。",
				].join("\n"),
				requestId: `router:commit-failed:${file}:${seq}:${round}`,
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
			current.gateAttemptedSeq = seq;
			if (plan !== undefined) {
				// 计划与失败结果留痕（strict JSON：只写有值键）
				current.commit = { files: [...plan.files], message: plan.message, result: reason, round };
			}
			return undefined;
		},
		ctx,
	);
}
