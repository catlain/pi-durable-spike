// 合并后收口与同轮清理（change durable-router-pr-gate 批 G §6.1–§6.3；design D11 / D10）。
// 触发点：reconcileOneDispatch 两处接线（router-pr-reconcile.ts）——写回 commit 之后紧随
// maybeStartArchiveFlow（归档流程对 route !== "change" / archive PR 已存在的分派早退 return，
// 收口判定归本文件），以及 open.length === 0 的重放兜底分支（写回已落盘、归档流程未跑完的崩溃窗口）。
// 判定（isCloseReady，幂等、无 seq 锚定，design D11）：status === "awaiting_merge" && prs[] 非空 &&
// 全部 state === "merged" &&（route === "quick_fix" || prs[] 含 phase === "archive"）。route change
// 尚无 archive 记录时不停在这里——归档流程先把归档 PR 提出来，对账推进 merged 后再进本判定（D9）；
// quick_fix 无归档步骤，全 merged 直接收口（D10：与 change route 的差别仅此一处）。
// 核销复用批 B closeDispatchedEntry（幂等：先核销后 commit——核销后 commit 前崩溃 → 重放再核销是空
// 操作、commit 重做；失败只留痕不阻断收口——卡在 awaiting_merge 会永久占名额，比条目暂时留 open 更伤）。
// 同轮清理（§6.2，design D11）：收口 commit 落定后立即 cleanupDispatchWorktreesOnce（router-pr-reset.ts
// 单源，与 retryWorktreeCleanup 下一轮兜底共用同一写回形态）：成功清空 worktrees / cleanupNote，失败只写
// cleanupNote（分派已 closed 释放名额，下一轮对账兜底重试）。
// 纪律（Design Note §7「commit 回调内禁 IO」）：核销（backlog 引擎）与清理（worktree remove / branch -D）
// 全部 IO 在 commit 外先行完成；commit 内复核 isCloseReady（status + prs 终态，重放 / 竞态安全——无 seq
// 锚定，条件即终态）。
import type { Context } from "@earendil-works/chord/context";
import type { DispatchRecord } from "./dispatch-record.ts";
import { cleanupDispatchWorktreesOnce } from "./router-pr-reset.ts";
import { closeDispatchedEntry, describeCloseOutcomes } from "./router-close.ts";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";
import type { LoopRuntime } from "./router-dispatch.ts";

/** 收口判定（幂等、无 seq 锚定，design D11）：见文件头。 */
function isCloseReady(record: DispatchRecord | undefined): boolean {
	if (record === undefined || record.status !== "awaiting_merge") return false;
	const prs = record.prs ?? [];
	if (prs.length === 0 || prs.some((pr) => pr.state !== "merged")) return false;
	return record.route === "quick_fix" || prs.some((pr) => pr.phase === "archive");
}

/**
 * 合并后收口（6.1 / 6.3，design D11 / D10）：接线点见文件头。核销在 commit 外先行（先核销后 commit，
 * 重放空操作）；commit 内复核 isCloseReady（status + prs 终态，重放 / 竞态安全）；核销失败只留痕
 * closeNote、分派照常 closed（核销失败不阻断收口，closeApprovedDispatch 同口径）。收口落定后同轮清理。
 */
export async function maybeCloseMergedDispatch(runtime: LoopRuntime, file: string, ctx: Context): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	if (!isCloseReady(doc?.dispatches[file])) return;
	const cwd = doc?.cwd ?? DEFAULT_ROUTER_CWD;
	const outcomes = closeDispatchedEntry(cwd, file);
	const failed = outcomes.filter((outcome) => !outcome.ok);
	if (failed.length > 0) {
		runtime.report(new Error(`条目 ${file} 核销未成功（分派仍收口）：${describeCloseOutcomes(failed)}`));
	}
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (!isCloseReady(current)) return undefined;
			current.status = "closed";
			current.closeNote = describeCloseOutcomes(outcomes);
			return undefined;
		},
		ctx,
	);
	// 同轮清理（6.2，design D11）：收口 commit 落定后立即清 worktree——成功清空、失败只写 cleanupNote
	// （下一轮 gate 对账 retryWorktreeCleanup 兜底重试）
	await cleanupDispatchWorktreesOnce(runtime, file, ctx);
}
