// 对账前置：条目已 closed → 按「已由他方清偿」收口（change fix-router-reconcile-doc-close-gaps 任务 1.4 ① 拆出；
// 从 router-pr-reconcile.ts 抽出——shepherd 200 行阈值；规则口径见 router-pr-reconcile.ts 文件头「对账前置」条）。
// 单条判定（reconcileOneDispatch 首行调用，返回 true 即 return）：readEntryStatus(doc?.cwd ?? DEFAULT_ROUTER_CWD,
// file) === "closed" 才触发——读不到（undefined）不触发，条目缺失不是「已清偿」。
// 核销复用 closeDispatchedEntry + describeCloseOutcomes（router-close.ts 单源；引擎对已 closed 条目幂等返回「已是
// closed 态」）；写回同一 durable commit 里 status = "closed" + closeNote（前缀「已由他方清偿（条目已 closed，第 N
// 轮对账收口）」，与「PR 合并后收口」可区分）；prs[] / note / ruling 不删（台账留档）。
// commit 内前置复核口径（review M5）：current === undefined || current.status === "closed" → return undefined
// —— 四态之一即写（不是 status === "awaiting_merge"，那是打回重置的单态前提）；重放时写回后 status 已是 closed，
// 被该守卫早退（不写第二个反向条件——R2 Minor 1）。
// 纪律（Design Note §7「commit 回调内禁 IO」）：核销（backlog 引擎）与清理（worktree remove / branch -D）全部 IO
// 在 commit 外先行完成；cleanupDispatchWorktreesOnce 同轮跟进（其 status === "closed" 前置；单源、不复制第二份）。
import type { Context } from "@earendil-works/chord/context";
import { closeDispatchedEntry, describeCloseOutcomes, readEntryStatus } from "./router-close.ts";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { cleanupDispatchWorktreesOnce } from "./router-pr-reset.ts";

/**
 * 条目已 closed → 按「已由他方清偿」收口：核销 → commit（status closed + closeNote）→ 同轮清理 worktree。
 * 返回 true = 已收口（调用方 return：不 gh pr view、不打回、不投冲突告知、不调 postMergeWiring /
 * maybeStartArchiveFlow——design D1 有意跳过归档）；false = 条目非 closed / 读不到，照常走 PR 三态对账。
 */
export async function settleClosedEntryDispatch(
	runtime: LoopRuntime,
	round: number,
	file: string,
	ctx: Context,
): Promise<boolean> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const cwd = doc?.cwd ?? DEFAULT_ROUTER_CWD;
	if (readEntryStatus(cwd, file) !== "closed") return false;
	const outcomes = closeDispatchedEntry(cwd, file);
	const failed = outcomes.filter((outcome) => !outcome.ok);
	if (failed.length > 0) {
		runtime.report(new Error(`条目 ${file} 核销未成功（分派仍按已由他方清偿收口）：${describeCloseOutcomes(failed)}`));
	}
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status === "closed") return undefined;
			current.status = "closed";
			current.closeNote = `已由他方清偿（条目已 closed，第 ${round} 轮对账收口）——${describeCloseOutcomes(outcomes)}`;
			return undefined;
		},
		ctx,
	);
	await cleanupDispatchWorktreesOnce(runtime, file, ctx);
	return true;
}
