// PR 审查链路接缝的测试夹具（change durable-pr-review-gate 任务 3.1；从 pr-reconcile-testkit.ts 拆出
// ——shepherd 200 行阈值：该文件恰 200 行，加委托即超；先例 router-rotation.ts / archive-gate-testkit.ts
// 各链路一文件）。三件套：门禁进程面（gate runner）+ 合并 gh 面 + 删远端分支 git 面。
// 隔离纪律（任务书硬约束）：夹具假实现记录入参，绝不真实执行 npm / python / gh / git（openRouterHarness
// 的对账面注入在 pr-reconcile-testkit.ts，与本文件互不 import——防循环，同 archive-gate-testkit 先例）。
import { resolve } from "node:path";
import { setGateRunner, type GateProcessRunner } from "../../durable-ext/router-pr-gate-seams";
import { setMergeGh, setMergeGit } from "../../durable-ext/router-pr-seams";
import type { PrRecord, WorktreeRecord } from "../../durable-ext/dispatch-record";
import { CLUSTER_REL_SEG, dispatchWorktreeRoot } from "../../durable-ext/paths";
import type { GhRunner } from "../../durable-ext/router-pr-types";
import type { WorktreeGitRunner } from "../../durable-ext/worktree-types";

// ─── 门禁口径测试的共享夹具（router-pr-gate.test.ts / router-pr-gate-red.test.ts 单源）────────

export const DISPATCH_ID = "20270101-000000-c1";
export const SPIKE_REPO_ROOT = "/fake/cluster/pi-durable-spike";
export const SPIKE_WT_PATH = "/fake/worktrees/workbench-c1/pi-durable-spike";
export const OUTER_REPO_ROOT = "/fake/main-repo";
export const OUTER_WT_PATH = dispatchWorktreeRoot(DISPATCH_ID);
export const OUTER_CLUSTER_ROOT = resolve(OUTER_WT_PATH, ...CLUSTER_REL_SEG.split("/"));

/** spike 仓 PR 夹具（design D5 分支 1）。 */
export function spikePr(): PrRecord {
	return {
		repo: "pi-durable-spike",
		repoRoot: SPIKE_REPO_ROOT,
		branch: "workbench/c1-pi-durable-spike",
		phase: "work",
		url: "https://github.com/catlain/pi-durable-spike/pull/21",
		state: "open",
	};
}

/** 外层仓 PR 夹具（design D5 分支 2）。 */
export function outerPr(): PrRecord {
	return {
		repo: "agent",
		repoRoot: OUTER_REPO_ROOT,
		branch: `workbench/${DISPATCH_ID}-agent`,
		phase: "work",
		url: "https://github.com/catlain/agent-home/pull/11",
		state: "open",
	};
}

/** 其他岛仓 PR 夹具（design D5 分支 3：未定义门禁 → 留人）。 */
export function islandPr(): PrRecord {
	return { ...spikePr(), repo: "pi-shepherd", repoRoot: "/fake/cluster/pi-shepherd" };
}

/** 检出记录夹具（WorktreeRecord 最小三元）。 */
export function gateWorktree(repoRoot: string, path: string): WorktreeRecord {
	return { repoRoot, path, branch: "workbench/c1-x" };
}

// ─── 接缝假面（三件套）────────────────────────────────────────────

/** 一次门禁进程调用的入参记录（断言命令 / 参数 / 跑点）。 */
export type GateCall = { readonly command: string; readonly args: string; readonly cwd: string };

/**
 * 假门禁进程执行面：按预设返回 { ok, text }（缺省 ok:true 无害面——text 空）；error 设置则抛错
 * （模拟超时 / 接缝实现异常路径——runPrGate 兜底 catch 归失败）。calls 收 { command, args 串, cwd }。
 */
export function fakeGateRunner(
	options: {
		readonly calls?: GateCall[];
		readonly ok?: boolean;
		readonly text?: string;
		readonly error?: string;
	} = {},
): GateProcessRunner {
	return async (command, args, cwd) => {
		options.calls?.push({ command, args: args.join(" "), cwd });
		if (options.error !== undefined) throw new Error(options.error);
		return { ok: options.ok !== false, text: options.text ?? "" };
	};
}

/** 假合并 gh 执行面（pr merge / close --comment / comment 三调用共用）：calls 收 args 串；error 抛错。 */
export function fakeMergeGh(
	options: { readonly calls?: string[]; readonly stdout?: string; readonly error?: string } = {},
): GhRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (options.error !== undefined) throw new Error(options.error);
		return { stdout: options.stdout ?? "", stderr: "" };
	};
}

/** 假删远端分支 git 面（push origin --delete）：calls 收 args 串；error 抛错。 */
export function fakeMergeGit(
	options: { readonly calls?: string[]; readonly error?: string } = {},
): WorktreeGitRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (options.error !== undefined) throw new Error(options.error);
		return { stdout: "", stderr: "" };
	};
}

/** 审查链路三接缝的缺省注入（无害态 + 记录面；定制返回的用例 open 后用 set* 覆盖注入）。 */
export function installDefaultPrReviewFakes() {
	const gate = fakeGateRunner();
	const mergeGh = fakeMergeGh();
	const mergeGit = fakeMergeGit();
	setGateRunner(gate);
	setMergeGh(mergeGh);
	setMergeGit(mergeGit);
	return { gate, mergeGh, mergeGit };
}

/** 恢复生产面（测试文件 afterEach 用；生产代码路径回到真实实现）。 */
export function restorePrReviewFakes(): void {
	setGateRunner(undefined);
	setMergeGh(undefined);
	setMergeGit(undefined);
}
