// router-worktree 建拆测试夹具（change durable-router-pr-gate 任务 2.1 / 2.2；按 test-file-split-recipe
// 从 router-worktree.test.ts 拆出——shepherd 200 行阈值：create / remove 两组用例各一文件，helper 单源在此）。
// 隔离纪律（任务书硬约束）：临时 bare 仓 + 临时检出做真 git worktree add / list / remove；manifest 岛
// 清单与 WORKTREE_ROOT / 主检出根走注入；绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirRegistry } from "./temp-dir-testkit";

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

export const islandWorktreePath = (f: Fixture, dispatch = DISPATCH) =>
	join(f.root, "worktrees", `workbench-${dispatch}`, "git", "github.com", "catlain", "pi-backlog");

export const outerWorktreePath = (f: Fixture, dispatch = DISPATCH) => join(f.root, "worktrees", `workbench-${dispatch}`);
