// merged PR 的合并树台账登记面（change durable-pr-review-gate 批 D2——从 router-pr-reconcile.ts 拆出，
// shepherd 200 行阈值：对账文件给「审查接线 + 复调」腾位，先例 router-pr-reset.ts / router-pr-seams.ts 同文件拆出）。
// design D13：`git fetch origin`（PR 的主检出侧 repoRoot）→ `git rev-parse <mergeCommit>^{tree}` 解析纯树 OID
// （台账 CLI 只收 40/64 位小写 hex，不收 revspec）→ `register <treeOid>`（登记仓 = repoRoot：岛仓 PR 登记
// 岛仓台账、外层仓 PR 登记外层仓台账）。任一步失败返回 ok=false 全文留痕（调用方归入 failures，
// PR 保持 open 下一轮重试）。全部 IO 在 durable commit 外（Design Note §7「commit 回调内禁 IO」）。
import { registerLedgerEntry, reconcileGitRun, type PrViewPayload } from "./router-pr-seams.ts";
import { describeError, WORKTREE_TIMEOUT_MS } from "./worktree-git.ts";

export type MergedTreeOutcome = { ok: true; treeOid: string } | { ok: false; text: string };

/** merged → 合并树台账登记（design D13；口径见文件头）。 */
export async function registerMergedTree(
	payload: PrViewPayload,
	repoRoot: string,
): Promise<MergedTreeOutcome> {
	const commitOid = payload.mergeCommit?.oid;
	if (typeof commitOid !== "string" || commitOid === "") {
		return { ok: false, text: "gh pr view 未回 mergeCommit.oid，无法登记合并树（下一轮重试）" };
	}
	try {
		await reconcileGitRun(["fetch", "origin"], repoRoot, WORKTREE_TIMEOUT_MS);
		const { stdout } = await reconcileGitRun(["rev-parse", `${commitOid}^{tree}`], repoRoot, WORKTREE_TIMEOUT_MS);
		const treeOid = stdout.trim();
		const ledger = await registerLedgerEntry(treeOid, repoRoot);
		if (!ledger.ok) return { ok: false, text: `台账登记失败（下一轮重试）：${ledger.text}` };
		return { ok: true, treeOid };
	} catch (error) {
		return { ok: false, text: `fetch / rev-parse 失败（下一轮重试）：${describeError(error)}` };
	}
}
