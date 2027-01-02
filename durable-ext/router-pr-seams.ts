// PR 对账的注入接缝（change durable-router-pr-gate 批 E §4.1，任务书约束 4；形态同批 C router-pr-types.ts
// 的 gh 执行面 / 批 B dispatch-worktree.ts 的 builder 注入——shepherd 200 行阈值从 router-pr-reconcile.ts
// 拆出：接缝定义 + 生产实现在此，对账流程在 router-pr-reconcile.ts）。
// 安全隔离（任务书硬约束）：gh pr view / git fetch + rev-parse / 守卫台账 CLI / worktree 清理四处一律经
// 可注入接缝——生产 = 真实调用（真实 gh、真实 git、真实 python 台账 CLI、真实 removeDispatchWorktrees）；
// 测试注入假实现记录入参，绝不写真实守卫台账、绝不真实 fetch、绝不触碰真实 ~/.pi/agent.worktrees。
// 簇级 vitest 基座 fileParallelism: false（串行），模块级注入点无并发竞态；每个用例经夹具 open 覆盖注入。
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { CLUSTER_ROOT } from "./paths.ts";
import { removeDispatchWorktrees } from "./router-worktree.ts";
import { defaultGh, type GhRunner } from "./router-pr-types.ts";
import { defaultGit, describeError, WORKTREE_TIMEOUT_MS } from "./worktree-git.ts";
import type { WorktreeGitRunner } from "./worktree-types.ts";

const execFileAsync = promisify(execFile);

/** 台账 CLI 路径（design D13：仓级内容门台账登记入口在簇根 scripts/git-guard/；登记仓 = 进程 cwd）。 */
export const GATE_LEDGER_SCRIPT = join(CLUSTER_ROOT, "scripts", "git-guard", "git_guard_gate_ledger.py");

/**
 * `gh pr view --json state,mergedAt,mergeCommit,mergeable` 的输出形态（mergeCommit 是 {oid} 包装；未合并可为 null）。
 * `mergeable` = GitHub 异步计算的合并可行性（取值 `MERGEABLE` / `CONFLICTING` / `UNKNOWN`；`UNKNOWN` 是尚未算完的
 * 瞬时态，按非冲突处理，等下一轮再看——change router-pr-conflict-reconcile 任务 1.1，design D1）。
 */
export type PrViewPayload = {
	state?: string;
	mergedAt?: string | null;
	mergeCommit?: { oid?: string } | null;
	mergeable?: string | null;
};

/** 台账登记接缝（design D13）：入参 = mergeCommit 树 OID（40/64 位纯 hex，revspec 先 rev-parse 解析）与登记仓根。 */
export type LedgerRegistrar = (treeOid: string, repoRoot: string) => Promise<{ ok: boolean; text: string }>;

/** 生产台账登记：`python scripts/git-guard/git_guard_gate_ledger.py register <treeOid>`（cwd = repoRoot）。 */
const realLedgerRegistrar: LedgerRegistrar = async (treeOid, repoRoot) => {
	try {
		const { stdout } = await execFileAsync("python", [GATE_LEDGER_SCRIPT, "register", treeOid], {
			cwd: repoRoot,
			timeout: WORKTREE_TIMEOUT_MS,
			windowsHide: true,
			maxBuffer: 8 * 1024 * 1024,
		});
		return { ok: true, text: stdout };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
};

let ledgerRegistrar: LedgerRegistrar = realLedgerRegistrar;

/** 测试注入台账登记面；传 undefined 恢复生产实现。生产代码不得调用——接线在模块加载时已是真实面。 */
export function setLedgerRegistrar(next?: LedgerRegistrar): void {
	ledgerRegistrar = next ?? realLedgerRegistrar;
}

/** 供流程文件消费的登记入口（接缝状态的单一读取点；流程不直接持 set 面变量）。 */
export function registerLedgerEntry(treeOid: string, repoRoot: string): Promise<{ ok: boolean; text: string }> {
	return ledgerRegistrar(treeOid, repoRoot);
}

let viewGh: GhRunner = defaultGh;

/** 测试注入 gh pr view 执行面（缺省 defaultGh）。生产代码不得调用。 */
export function setPrViewGh(next?: GhRunner): void {
	viewGh = next ?? defaultGh;
}

export function viewPr(args: readonly string[], cwd: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
	return viewGh(args, cwd, timeoutMs);
}

// 归档链路的 gh 执行面（批 F §5.2，design D9）：gh pr create / pr edit（经 pushAndCreatePrs 的 runGh 入参
// 消费）——与 viewGh 分开注入（对账查询与归档创建是两条链路，测试各自记录）；形态同 setPrViewGh。
let archiveGh: GhRunner = defaultGh;

/** 测试注入归档 gh pr create / edit 执行面（缺省 defaultGh）。生产代码不得调用。 */
export function setArchiveGh(next?: GhRunner): void {
	archiveGh = next ?? defaultGh;
}

export function archiveGhRun(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
	return archiveGh(args, cwd, timeoutMs);
}

let reconcileGit: WorktreeGitRunner = defaultGit;

/** 测试注入 fetch / rev-parse 的 git 执行面（缺省 defaultGit）。生产代码不得调用。 */
export function setReconcileGit(next?: WorktreeGitRunner): void {
	reconcileGit = next ?? defaultGit;
}

export function reconcileGitRun(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
	return reconcileGit(args, cwd, timeoutMs);
}

/** 清理重试接缝（4.2）：生产 = removeDispatchWorktrees（批 B：先岛仓后外层仓、失败返回留痕文案不抛）。 */
export type DispatchWorktreeRemover = typeof removeDispatchWorktrees;

let worktreeRemover: DispatchWorktreeRemover = removeDispatchWorktrees;

/** 测试注入清理面；传 undefined 恢复生产实现。生产代码不得调用。 */
export function setPrWorktreeRemover(next?: DispatchWorktreeRemover): void {
	worktreeRemover = next ?? removeDispatchWorktrees;
}

export function removeDispatchWorktreesViaSeam(
	dispatchId: string,
	worktrees: Parameters<DispatchWorktreeRemover>[1],
	options?: Parameters<DispatchWorktreeRemover>[2],
): ReturnType<DispatchWorktreeRemover> {
	return worktreeRemover(dispatchId, worktrees, options);
}

// ─── 合并执行面（change durable-pr-review-gate 任务 3.1，design D9；门禁实跑接缝已按 200 行阈值拆至
// router-pr-gate-seams.ts——每链路接缝一文件先例）────────────────────────────
// gh pr merge / pr close --comment / pr comment 三调用一条 gh 面（生产 defaultGh，超时由消费方传
// GH_TIMEOUT_MS）；删远端分支 git push origin --delete 走独立 git 面。与 viewGh / archiveGh 分开注入
// （每流程面单独 set* 先例：对账查询 / 归档创建 / 合并处置是三条链路，测试各自记录互不污染）。
let mergeGh: GhRunner = defaultGh;

/** 测试注入合并 gh 执行面（缺省 defaultGh）。生产代码不得调用。 */
export function setMergeGh(next?: GhRunner): void {
	mergeGh = next ?? defaultGh;
}

export function mergeGhRun(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
	return mergeGh(args, cwd, timeoutMs);
}

let mergeGit: WorktreeGitRunner = defaultGit;

/** 测试注入删远端分支的 git 执行面（缺省 defaultGit）。生产代码不得调用。 */
export function setMergeGit(next?: WorktreeGitRunner): void {
	mergeGit = next ?? defaultGit;
}

export function mergeGitRun(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
	return mergeGit(args, cwd, timeoutMs);
}

// ─── 审查链路 gh 面（change durable-pr-review-gate 任务 4.2，design D9「每流程面单独 set*」）：
// gh pr diff <url>（审查准备：diff 落临时文件，命令给路径不内联）——与 viewGh（对账查询）/ archiveGh
//（归档创建）/ mergeGh（处置）分开注入，测试各自记录互不污染。运行目录 = pr.repoRoot（主检出侧），
// 超时 GH_TIMEOUT_MS（消费方传）。
let reviewGh: GhRunner = defaultGh;

/** 测试注入审查链路 gh pr diff 执行面（缺省 defaultGh）。生产代码不得调用。 */
export function setReviewGh(next?: GhRunner): void {
	reviewGh = next ?? defaultGh;
}

export function reviewGhRun(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
	return reviewGh(args, cwd, timeoutMs);
}
