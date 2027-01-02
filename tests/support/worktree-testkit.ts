// router-worktree 建拆测试夹具（change durable-router-pr-gate 任务 2.1 / 2.2；按 test-file-split-recipe
// 从 router-worktree.test.ts 拆出——shepherd 200 行阈值：create / remove 两组用例各一文件，helper 单源在此）。
// 隔离纪律（任务书硬约束）：临时 bare 仓 + 临时检出做真 git worktree add / list / remove；manifest 岛
// 清单与 WORKTREE_ROOT / 主检出根走注入；绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchWorktreeBuilder } from "../../durable-ext/dispatch-worktree";
import type { WorktreeRecord } from "../../durable-ext/dispatch-record";
import type { GhRunner, PrTarget } from "../../durable-ext/router-pr-types";
import { defaultGit } from "../../durable-ext/worktree-git";
import type { WorktreeGitRunner } from "../../durable-ext/worktree-types";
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

/** 种子仓（批 C 任务 3.1 夹具）：git init -b <branch> + 身份 + 首提交（worktree add 基点与幂等判据需要有效 HEAD）。 */
export function makeSeededRepo(root: string, branch: string): string {
	mkdirSync(root, { recursive: true });
	git(["init", "-q", "-b", branch], root);
	git(["config", "user.email", "test@example.com"], root);
	git(["config", "user.name", "test"], root);
	writeFileSync(join(root, "seed.txt"), "seed\n", "utf-8");
	git(["add", "."], root);
	git(["commit", "-q", "-m", "seed"], root);
	return root;
}

/** worktree 检出（批 C 任务 3.1 夹具）：`worktree add -b <branch> <path> HEAD`，分支名缺省 workbench/<dispatchId>-agent。 */
export function makeCheckout(mainRepo: string, worktreeRoot: string, dispatchId: string, branch?: string): string {
	const wtPath = join(worktreeRoot, `workbench-${dispatchId}`);
	git(["worktree", "add", "-b", branch ?? `workbench/${dispatchId}-agent`, wtPath, "HEAD"], mainRepo);
	return wtPath;
}

/** git 执行面 spy（真执行照常，调用参数与 env 逐条记录供断言；批 C 任务 3.1 幂等 / SKIP_TESTS 用例用）。
 * 批 I 任务 8.7 补缺：timeoutMs 记录（可选字段，既有用例的调用面不变）——提交面超时透传断言用；
 * change fix-router-commit-main-checkout-mapping 任务 4.1：cwd 记录（可选字段）——主检出路径映射后提交落检出断言用。 */
export function spyGit(calls: { args: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number; cwd?: string }[]): WorktreeGitRunner {
	return async (args, cwd, timeoutMs, env) => {
		calls.push({ args: [...args], env, timeoutMs, cwd });
		return defaultGit(args, cwd, timeoutMs, env);
	};
}

/** gh 调用记录（bodyText = --body-file 指向的临时文件内容，删除前同步读出供断言；批 C 任务 3.2）。 */
export type GhCall = { args: string[]; bodyText?: string };

/**
 * 假 gh 执行面（批 C 任务 3.2；隔离纪律：绝不触真实 gh）：记录调用参数与 body 文件内容，按脚本返回预设
 * URL（/pull/<seq> 自增）或抛错；edit 分支命中 editError 抛错。
 */
export function fakeGh(
	script: { createError?: string; editError?: string; urlPrefix?: string },
	calls: GhCall[] = [],
): GhRunner {
	const urlPrefix = script.urlPrefix ?? "https://github.com/catlain/agent-home/pull";
	let seq = 10;
	return async (args) => {
		const bodyIndex = args.indexOf("--body-file");
		const bodyText = bodyIndex >= 0 ? readFileSync(args[bodyIndex + 1] as string, "utf-8") : undefined;
		calls.push({ args: [...args], bodyText });
		if (args[0] === "pr" && args[1] === "create") {
			if (script.createError !== undefined) throw new Error(script.createError);
			seq += 1;
			return { stdout: `${urlPrefix}/${seq}\n`, stderr: "" };
		}
		if (args[0] === "pr" && args[1] === "edit" && script.editError !== undefined) throw new Error(script.editError);
		return { stdout: "", stderr: "" };
	};
}

/** git 执行面假面（批 C 任务 3.2）：记录命令行；failOn.cmd 命中即抛错（其余真执行）。 */
export function fakeGit(calls: string[], failOn?: { cmd: string; message: string }): WorktreeGitRunner {
	return async (args, cwd, timeoutMs, env) => {
		calls.push([...args].join(" "));
		if (failOn !== undefined && args[0] === failOn.cmd) throw new Error(failOn.message);
		return defaultGit(args, cwd, timeoutMs, env);
	};
}

/**
 * 双仓 targets 夹具（批 C 任务 3.2）：外层仓检出（master）+ 岛仓检出（main），两仓各有临时 bare origin
 *（makeFixture 形态）；worktreeRoot 与检出都在 tempDir 登记的临时目录内（调用方 afterEach 清理）。
 */
export function makePrTargets(): { targets: PrTarget[]; fixture: Fixture; worktreeRoot: string } {
	const fixture = makeFixture();
	const worktreeRoot = tempDirRegistry().tempDir("durable-pr-wtroot-");
	const outerWt = makeCheckout(fixture.mainRepoRoot, worktreeRoot, "d1");
	const islandWt = makeCheckout(fixture.islandCheckout, worktreeRoot, "d1-island", "workbench/d1-pi-backlog");
	return {
		fixture,
		worktreeRoot,
		targets: [
			{ wtPath: outerWt, repoRoot: fixture.mainRepoRoot, branch: "workbench/d1-agent", slug: "agent-home" },
			{ wtPath: islandWt, repoRoot: fixture.islandCheckout, branch: "workbench/d1-pi-backlog", slug: "pi-backlog" },
		],
	};
}
