// router-worktree 建拆测试夹具（change durable-router-pr-gate 任务 2.1 / 2.2；按 test-file-split-recipe
// 从 router-worktree.test.ts 拆出——shepherd 200 行阈值：create / remove 两组用例各一文件，helper 单源在此）。
// 隔离纪律（任务书硬约束）：临时 bare 仓 + 临时检出做真 git worktree add / list / remove；manifest 岛
// 清单与 WORKTREE_ROOT / 主检出根走注入；绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchWorktreeBuilder } from "../../durable-ext/dispatch-worktree";
import type { WorktreeRecord } from "../../durable-ext/dispatch-record";
import { tempDirRegistry } from "./temp-dir-testkit";

/**
 * dispatch 相位 / gate 兑底共用的假建立面（批 B，任务书硬约束：夹具默认注入假实现——记录调用、返回夹具
 * WorktreeRecord、不落盘，绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees）。options.calls
 * 收 dispatch-id 调用序列（断言「建检出先于建 owner」等）；ok=false 模拟建失败（重试幂等用例）；
 * worktrees 定制返回记录（缺省一条外层仓形态）。
 */
export function fakeDispatchWorktreeBuilder(
	options: { readonly calls?: string[]; readonly ok?: boolean; readonly worktrees?: readonly WorktreeRecord[] } = {},
): DispatchWorktreeBuilder {
	return async (dispatchId) => {
		options.calls?.push(dispatchId);
		if (options.ok === false) {
			return { ok: false, text: `fake worktree 建立失败（注入）：${dispatchId}`, worktrees: [] };
		}
		const worktrees: readonly WorktreeRecord[] = options.worktrees ?? [
			{
				repoRoot: `/fake/main-repo`,
				path: `/fake/worktrees/workbench-${dispatchId}`,
				branch: `workbench/${dispatchId}-agent`,
			},
		];
		return { ok: true, text: `fake worktrees for ${dispatchId}`, worktrees: [...worktrees] };
	};
}

export const DISPATCH = "20261231-000000-aa";

export function git(args: string[], cwd: string): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

/** bare origin + 主检出对：seed 仓做首提交 push 到 bare，再 clone 出主检出（含 origin remote + origin/HEAD）。 */
function makeRepoPair(root: string, name: string, defaultBranch: "master" | "main"): string {
	const origin = join(root, `origin-${name}.git`);
	const seed = join(root, `seed-${name}`);
	mkdirSync(seed, { recursive: true });
	git(["init", "-q", "-b", defaultBranch], seed);
	git(["config", "user.email", "test@example.com"], seed);
	git(["config", "user.name", "test"], seed);
	writeFileSync(join(seed, "seed.txt"), `${name} seed\n`, "utf-8");
	git(["add", "."], seed);
	git(["commit", "-q", "-m", "seed"], seed);
	git(["init", "-q", "--bare", "-b", defaultBranch, origin], root);
	git(["push", "-q", origin, defaultBranch], seed);
	const checkout = join(root, name);
	git(["clone", "-q", origin, checkout], root);
	return checkout;
}

export type Fixture = {
	readonly root: string;
	readonly mainRepoRoot: string;
	readonly mainClusterRoot: string;
	readonly manifestPath: string;
	readonly islandCheckout: string;
};

/** 标准夹具：外层仓（master）+ 岛仓 pi-backlog（main）+ manifest 两岛名（pi-backlog / pi-memory）。 */
export function makeFixture(): Fixture {
	const root = tempDirRegistry().tempDir("worktree-fixture-");
	const mainRepoRoot = makeRepoPair(root, "agent-home", "master");
	const islandCheckout = makeRepoPair(root, "pi-backlog", "main");
	const manifestPath = join(root, "manifest.json");
	writeFileSync(manifestPath, JSON.stringify({ islands: ["pi-backlog", "pi-memory"] }), "utf-8");
	return { root, mainRepoRoot, mainClusterRoot: root, manifestPath, islandCheckout };
}

export const ENTRY_HIT = "# 条目\n- 到哪了: 改 pi-backlog/src/a.ts\n- 涉及: pi-backlog/src/\n";

export function opts(f: Fixture) {
	return {
		worktreeRoot: join(f.root, "worktrees"),
		mainRepoRoot: f.mainRepoRoot,
		mainClusterRoot: f.mainClusterRoot,
		manifestPath: f.manifestPath,
	};
}

/**
 * 无 origin/HEAD 的仓形态（批 B 约束 6：git init + remote add 建的仓没有该 ref，fetch 默认不建）：
 * 返回检出路径。与 clone 形态（makeRepoPair）相反，symbolic-ref refs/remotes/origin/HEAD 探测会失败。
 */
export function makeInitOnlyCheckout(root: string, name: string, originPath: string, defaultBranch: string): string {
	const checkout = join(root, name);
	mkdirSync(checkout, { recursive: true });
	git(["init", "-q", "-b", defaultBranch], checkout);
	git(["config", "user.email", "test@example.com"], checkout);
	git(["config", "user.name", "test"], checkout);
	git(["remote", "add", "origin", originPath], checkout);
	git(["fetch", "-q", "origin", defaultBranch], checkout);
	return checkout;
}

export const islandWorktreePath = (f: Fixture, dispatch = DISPATCH) =>
	join(f.root, "worktrees", `workbench-${dispatch}`, "git", "github.com", "catlain", "pi-backlog");

export const outerWorktreePath = (f: Fixture, dispatch = DISPATCH) => join(f.root, "worktrees", `workbench-${dispatch}`);
