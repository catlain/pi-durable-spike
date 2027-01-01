// approve 后的提交 + PR + awaiting_merge 写回（change durable-router-pr-gate 批 D §3.4 / §3.5，design D5 / D6；
// 从 router-done-gate.ts 拆出——shepherd 200 行阈值，done 门与 stage 门共用同一接线）。
// 纪律（Design Note §7「commit 回调内禁 IO」）：publisher 的 IO（git add / commit / push、gh pr create / edit）
// 在 durable commit 之外执行——成功后在同一 commit 写 prs[]（phase work）+ 分派置 awaiting_merge + 清空 ruling
// + 提交留痕；commit 内按 seq 复核前置状态（awaiting_gate && reportSeq === seq，重放 / 竞态安全）。
// 不再收口：approve 后不调 closeApprovedDispatch、不核销条目（closed + 核销归「合并后收口」，change route 还要
// 归档——批 F §5 接线；quick_fix 与 change 同态停在 awaiting_merge 等用户合并）。
// 注入接缝（同批 B DispatchWorktreeBuilder 形态）：DispatchPublisher——生产 = executeCommitAndPrs（批 C 组合
// 入口）；测试夹具默认注入假 publisher（记录调用、返回夹具 prs，绝不真实 push / 调 gh——任务书安全隔离硬约束）。
import type { Context } from "@earendil-works/chord/context";
import type { DispatchRecord } from "./dispatch-record.ts";
import { executeCommitAndPrs } from "./router-commit-prs.ts";
import type { CommitAndPrsInput, CommitAndPrsOptions, CommitAndPrsResult } from "./router-commit-prs.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { PrOutcome } from "./router-pr-types.ts";

/** publisher 接缝（与 executeCommitAndPrs 同构；测试注入假实现，生产接线在模块加载时已是真实面）。 */
export type DispatchPublisher = (
	input: CommitAndPrsInput,
	options?: CommitAndPrsOptions,
) => Promise<CommitAndPrsResult>;

const realPublisher: DispatchPublisher = executeCommitAndPrs;

let publisher: DispatchPublisher = realPublisher;

/**
 * 测试注入 publisher（夹具假实现形态见 tests/support/publish-testkit.ts fakeDispatchPublisher）；
 * 传 undefined 恢复生产实现。生产代码不得调用——接线在模块加载时已是真实面。
 */
export function setDispatchPublisher(next: DispatchPublisher | undefined): void {
	publisher = next ?? realPublisher;
}

/** PrOutcome → PrRecord 落盘形态（phase / state 同构透传；strict JSON：number 缺省不写）。批 K 任务 10.2 ①
 * 去 export 降模块私有（仅 publishAndMarkAwaitingMerge 同模块消费，无外部调用点）。 */
function prRecordsOf(outcomes: readonly PrOutcome[]) {
	return outcomes.map((pr) => ({
		repo: pr.repo,
		repoRoot: pr.repoRoot,
		branch: pr.branch,
		phase: pr.phase,
		...(pr.number !== undefined ? { number: pr.number } : {}),
		url: pr.url,
		state: pr.state,
	}));
}

/** 组合入口入参组装（done 门与 stage 门共用：条目名 = backlog 文件名；PR 正文语境取分派记录的 route / changeName）。 */
export function commitAndPrsInputOf(
	record: DispatchRecord,
	file: string,
	plan: { readonly files: readonly string[]; readonly message: string },
): CommitAndPrsInput {
	return {
		plan,
		body: {
			entryName: file,
			route: record.route,
			changeName: record.changeName,
			message: plan.message,
		},
		worktrees: record.worktrees,
		existingPrs: record.prs,
	};
}

/**
 * publisher 执行 + 成功写回（approve 的提交链路，done 门 / stage 门共用）：
 * publisher（IO 在 commit 外）→ ok=false 原样返回（失败路径由调用方 reroute）；ok=true 在同一 commit 写
 * prs[] + awaiting_merge + 清空 ruling + gateAttemptedSeq + 提交留痕（design D6：提交后进入 awaiting_merge，
 * 不收口不核销）。先执行后 commit：commit 前崩溃 → 重放（新轮次 requestId）重新执行——提交层与 PR 层幂等
 * （已全在 HEAD 跳过 add / commit、existingPrs 复用已有 PR，批 C 口径）。
 */
export async function publishAndMarkAwaitingMerge(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	round: number,
	input: CommitAndPrsInput,
	ctx: Context,
	options?: CommitAndPrsOptions,
): Promise<CommitAndPrsResult> {
	const result = await publisher(input, options);
	if (!result.ok) return result;
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_gate" || current.reportSeq !== seq) {
				return undefined;
			}
			current.status = "awaiting_merge";
			current.gateAttemptedSeq = seq;
			// 处置完成清空待处置裁决（design D17：防陈旧裁决被重放）；提交与 PR 留痕进 commit（含全文）
			delete current.ruling;
			current.prs = prRecordsOf(result.prs);
			current.commit = {
				files: [...input.plan.files],
				message: input.plan.message,
				result: result.text,
				round,
			};
			return undefined;
		},
		ctx,
	);
	return result;
}

/**
 * 提交 / push / 提 PR 失败（或 approve 未附提交计划）的处置：失败输出全文投回 router 会话重新出计划 +
 * 分派保持 awaiting_gate 留痕（design D6 失败口径 = 既有 reroute：requestId `router:commit-failed:<file>:<seq>:<round>`
 * 带轮次，重试是新 run 不被去重拿回旧结论）。what 标明链路（完成检查 / verify）供投回文案。
 * 先投递后 commit（投递后 commit 前崩溃 → 重放再投被 requestId 去重兜底）。
 */
export async function rerouteCommitFailure(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	conversationId: import("@earendil-works/pi-durable").ConversationId,
	what: string,
	plan: { readonly files: readonly string[]; readonly message: string } | undefined,
	reason: string,
	ctx: Context,
): Promise<void> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle !== undefined) {
		await handle.submit(
			{
				type: "input",
				content: [
					`【提交失败 · 第 ${round} 轮】条目 ${file} 的${what}已 approve，但提交计划执行失败（分派保持待裁决，下一轮转将重新处理本请示）。`,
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
