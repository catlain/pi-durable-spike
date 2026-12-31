// 归档检出的 git IO 与分支约定（change durable-router-pr-gate 批 F §5.1 / §5.3，design D9；从
// router-archive-gate.ts 拆出——shepherd 行数阈值：流程编排归 router-archive-gate.ts，git 执行面归本文件，
// 同批 E「对账主流程 / 收口侧动作」的拆分先例）。
// 5.1：在分派的外层仓 worktree（repo === "agent"）path 上 `git fetch origin` + `git switch -c
// workbench/<dispatch-id>-archive origin/<默认分支>`（在 worktree 内切分支，不动主检出）；分支已存在 =
// 重试 / 崩溃重放，`git switch <branch>` 不带 -c——同批 B worktree add 的「分支已存在不带 -b」口径。
// 基点 origin/<默认分支>：默认分支复用 originDefaultBranch（origin/HEAD → manifest protectedBranch 回退）。
// 5.3：archiveDirect 直推 `git push origin HEAD:<默认分支>`（在归档检出根执行）。
// 安全隔离（任务书硬约束）：git 一律经 router-pr-seams.ts 的 reconcileGitRun 注入接缝（生产 = 真实 git，
// 测试注入假实现记录入参）——绝不真实 fetch / switch / push、绝不触碰真实 ~/.pi/agent.worktrees。
import type { WorktreeRecord } from "./dispatch-record.ts";
import { reconcileGitRun } from "./router-pr-seams.ts";
import { gitOk, originDefaultBranch, describeError, WORKTREE_TIMEOUT_MS } from "./worktree-git.ts";

/** 归档分支名（design D9）：workbench/<dispatch-id>-archive。 */
export function archiveBranchOf(dispatchId: string): string {
	return `workbench/${dispatchId}-archive`;
}

/**
 * 归档检出（5.1）：fetch + 切归档分支（基点 origin/<默认分支>）；分支已存在不带 -c（重试口径）。
 * 返回默认分支名供 push（archiveDirect 的 HEAD:<默认分支>、gh pr create 的 --base）复用，不重复解析。
 */
export async function prepareArchiveCheckout(
	agentWt: WorktreeRecord,
	archiveBranch: string,
): Promise<{ ok: true; defaultBranch: string } | { ok: false; text: string }> {
	try {
		await reconcileGitRun(["fetch", "origin"], agentWt.path, WORKTREE_TIMEOUT_MS);
		const runGit = (args: readonly string[], cwd: string, timeoutMs: number) => reconcileGitRun(args, cwd, timeoutMs);
		const defaultBranch = await originDefaultBranch(runGit, agentWt.repoRoot, WORKTREE_TIMEOUT_MS);
		const exists = await gitOk(runGit, ["rev-parse", "--verify", `refs/heads/${archiveBranch}`], agentWt.path, WORKTREE_TIMEOUT_MS);
		const args = exists ? ["switch", archiveBranch] : ["switch", "-c", archiveBranch, `origin/${defaultBranch}`];
		await reconcileGitRun(args, agentWt.path, WORKTREE_TIMEOUT_MS);
		return { ok: true, defaultBranch };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}

/** archiveDirect 直推（5.3）：`git push origin HEAD:<默认分支>`（在归档检出根执行）；失败返回全文留痕。 */
export async function pushArchiveDirect(
	agentWt: WorktreeRecord,
	defaultBranch: string,
): Promise<{ ok: true } | { ok: false; text: string }> {
	try {
		await reconcileGitRun(["push", "origin", `HEAD:${defaultBranch}`], agentWt.path, WORKTREE_TIMEOUT_MS);
		return { ok: true };
	} catch (error) {
		return { ok: false, text: `git push origin HEAD:${defaultBranch} 被拒：\n${describeError(error)}` };
	}
}
