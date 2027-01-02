// 主检出路径映射契约测试（change fix-router-commit-main-checkout-mapping 任务 4.2–4.7，design D1 / D2 / D4；
// 抄 router-commit-skip-tests.test.ts 形，helper 单源 worktree-testkit）。断言面六态：
// (a) files 给主检出路径 + 本 dispatch 有该仓 WorktreeRecord → 改写到检出提交：add / commit cwd = wtPath、
//     SKIP_TESTS=1 注入、主检出 HEAD 仍是 seed、repos[0].repoRoot = wtPath；
// (b) 同注入但 worktrees 为空 → 整份拒绝（文案含「主检出不是合法提交面」「分派检出内的绝对路径」），零写 git；
// (c) 直接调 commitRepoGroup：repoRoot = 主仓根 / 主仓根下的岛仓主检出根 → reject（D2 等值 + 其下）；
// (d) 回归：直给检出路径不被映射改写 → 正常提交、repos[0] = committed；
// (e) 岛仓产物 + 只有外层仓 record → 归属核验不等（岛仓不被外层仓 record 兜底）→ 拒绝；
// (f) 双 record：外层仓与岛仓产物各落各检出，repos[] 两条 repoRoot 各自正确。
// 隔离纪律：临时目录内的 git 仓与 worktree 检出执行；allowRoot / mainRepoRoot / worktreeRoot 全部注入临时路径
//（defaultAllowRoots 绑真实常量，不触发）；绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees。
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitRepoGroup } from "../durable-ext/router-commit-repo";
import { executeCommitPlan } from "../durable-ext/router-commit";
import { git, makeCheckout, makeSeededRepo, spyGit } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

type Call = { args: string[]; env?: NodeJS.ProcessEnv; cwd?: string };

/** 夹具：临时主检出（扮演 MAIN_REPO_ROOT）+ 其下嵌套岛仓主检出（pi-backlog，模拟 ~/.pi/agent/git/…/pi-backlog）。 */
function setup(prefix: string) {
	const root = tempDir(prefix);
	const mainRepo = makeSeededRepo(join(root, "main"), "main");
	const islandRepo = makeSeededRepo(join(mainRepo, "pi-backlog"), "main");
	const worktreeRoot = join(root, "worktrees");
	const opts = { allowRoot: [mainRepo, worktreeRoot], worktreeRoot, mainRepoRoot: mainRepo, timeoutMs: 30_000 };
	return { root, mainRepo, islandRepo, worktreeRoot, opts };
}

const writes = (calls: Call[]) => calls.filter((call) => call.args[0] === "add" || call.args[0] === "commit");

describe("executeCommitPlan · 主检出路径映射（design D1）与主检出断言（design D2）", () => {
	it("(a) 主检出路径 + 本 dispatch 检出记录 → 映射到检出提交；主检出 HEAD 不动", async () => {
		const { mainRepo, worktreeRoot, opts } = setup("durable-map-a-");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "ma");
		writeFileSync(join(mainRepo, "artifact.md"), "产物\n", "utf-8");
		writeFileSync(join(wtPath, "artifact.md"), "产物\n", "utf-8");
		const calls: Call[] = [];
		const result = await executeCommitPlan(
			{ files: [join(mainRepo, "artifact.md")], message: "feat: 映射提交" },
			{ ...opts, runGit: spyGit(calls), worktrees: [{ repoRoot: mainRepo, path: wtPath, branch: "workbench/ma-agent" }] },
		);
		expect(result.ok).toBe(true);
		const writeCalls = writes(calls);
		expect(writeCalls.length).toBe(2);
		writeCalls.forEach((call) => expect(call.cwd).toBe(wtPath));
		expect(writeCalls.find((call) => call.args[0] === "commit")?.env?.SKIP_TESTS).toBe("1");
		expect(git(["log", "-1", "--format=%s"], mainRepo).trim()).toBe("seed");
		expect(git(["log", "-1", "--format=%s"], wtPath).trim()).toBe("feat: 映射提交");
		expect(result.repos?.[0].repoRoot).toBe(resolve(wtPath));
	});

	it("(b) 主检出路径 + 无检出记录 → 整份拒绝，零 add / commit，两处均无新提交", async () => {
		const { mainRepo, worktreeRoot, opts } = setup("durable-map-b-");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "mb");
		writeFileSync(join(mainRepo, "artifact.md"), "产物\n", "utf-8");
		const calls: Call[] = [];
		const result = await executeCommitPlan(
			{ files: [join(mainRepo, "artifact.md")], message: "feat: 应被拒绝" },
			{ ...opts, runGit: spyGit(calls), worktrees: [] },
		);
		expect(result.ok).toBe(false);
		expect(result.text).toContain("主检出不是合法提交面");
		expect(result.text).toContain("分派检出内的绝对路径");
		expect(writes(calls)).toEqual([]);
		expect(git(["log", "-1", "--format=%s"], mainRepo).trim()).toBe("seed");
		expect(git(["log", "-1", "--format=%s"], wtPath).trim()).toBe("seed");
	});

	it("(c) commitRepoGroup：repoRoot = 主仓根 / 主仓根下岛仓主检出根 → reject「主检出不是合法提交面」", async () => {
		const { mainRepo, islandRepo, worktreeRoot, opts } = setup("durable-map-c-");
		const base = { pathspecs: ["artifact.md"], msgFile: join(mainRepo, "msg.txt"), timeoutMs: 30_000, worktreeRoot, mainRepoRoot: mainRepo };
		writeFileSync(base.msgFile, "feat: 不该提交\n", "utf-8");
		await expect(commitRepoGroup({ ...base, repoRoot: mainRepo })).rejects.toThrow("主检出不是合法提交面");
		// m2 扩域：等值之外，「其下」的岛仓主检出根同样拒绝
		await expect(commitRepoGroup({ ...base, repoRoot: islandRepo })).rejects.toThrow("主检出不是合法提交面");
		expect(git(["log", "-1", "--format=%s"], mainRepo).trim()).toBe("seed");
		expect(git(["log", "-1", "--format=%s"], islandRepo).trim()).toBe("seed");
		expect(opts.mainRepoRoot).toBe(mainRepo);
	});

	it("(d) 回归：直给检出路径不被映射改写 → 提交落检出、repos[0] = committed", async () => {
		const { mainRepo, worktreeRoot, opts } = setup("durable-map-d-");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "md");
		writeFileSync(join(wtPath, "artifact.md"), "产物\n", "utf-8");
		const result = await executeCommitPlan(
			{ files: [join(wtPath, "artifact.md")], message: "feat: 直给检出路径" },
			{ ...opts, worktrees: [{ repoRoot: mainRepo, path: wtPath, branch: "workbench/md-agent" }] },
		);
		expect(result.ok).toBe(true);
		expect(git(["log", "-1", "--format=%s"], wtPath).trim()).toBe("feat: 直给检出路径");
		expect(result.repos?.[0]).toMatchObject({ repoRoot: resolve(wtPath), action: "committed" });
	});

	it("(e) 岛仓产物 + 只有外层仓 record → 归属核验不等，不被兜底 → 拒绝，零 add / commit", async () => {
		const { mainRepo, islandRepo, worktreeRoot, opts } = setup("durable-map-e-");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "me");
		const islandFile = join(islandRepo, "artifact.md");
		writeFileSync(islandFile, "岛仓产物\n", "utf-8");
		mkdirSync(join(wtPath, "pi-backlog"), { recursive: true });
		// 检出内副本故意存在——排除 D1 existsSync 面，单独锁定归属核验不等
		writeFileSync(join(wtPath, "pi-backlog", "artifact.md"), "岛仓产物\n", "utf-8");
		const calls: Call[] = [];
		const result = await executeCommitPlan(
			{ files: [islandFile], message: "feat: 应被拒绝" },
			{ ...opts, runGit: spyGit(calls), worktrees: [{ repoRoot: mainRepo, path: wtPath, branch: "workbench/me-agent" }] },
		);
		expect(result.ok).toBe(false);
		expect(result.text).toContain("分派检出内的绝对路径");
		expect(writes(calls)).toEqual([]);
		expect(git(["log", "-1", "--format=%s"], wtPath).trim()).toBe("seed");
	});

	it("(f) 双 record：外层仓与岛仓产物各落各检出，repos[] 两条 repoRoot 各自正确", async () => {
		const { mainRepo, islandRepo, worktreeRoot, opts } = setup("durable-map-f-");
		const outerWt = makeCheckout(mainRepo, worktreeRoot, "mf");
		const islandWt = makeCheckout(islandRepo, worktreeRoot, "mf-pi-backlog", "workbench/mf-pi-backlog");
		const outerFile = join(mainRepo, "artifact.md");
		const islandFile = join(islandRepo, "artifact.md");
		for (const [src, wt] of [[outerFile, outerWt], [islandFile, islandWt]] as const) {
			writeFileSync(src, "产物\n", "utf-8");
			writeFileSync(join(wt, "artifact.md"), "产物\n", "utf-8");
		}
		const calls: Call[] = [];
		const result = await executeCommitPlan(
			{ files: [outerFile, islandFile], message: "feat: 双仓各落检出" },
			{
				...opts,
				runGit: spyGit(calls),
				worktrees: [
					{ repoRoot: mainRepo, path: outerWt, branch: "workbench/mf-agent" },
					{ repoRoot: islandRepo, path: islandWt, branch: "workbench/mf-pi-backlog" },
				],
			},
		);
		expect(result.ok).toBe(true);
		for (const wt of [outerWt, islandWt]) {
			expect(git(["log", "-1", "--format=%s"], wt).trim()).toBe("feat: 双仓各落检出");
		}
		expect(writes(calls).map((call) => call.cwd).sort()).toEqual([outerWt, outerWt, islandWt, islandWt].sort());
		expect(result.repos?.map((repo) => repo.repoRoot).sort()).toEqual([resolve(outerWt), resolve(islandWt)].sort());
		expect(git(["log", "-1", "--format=%s"], mainRepo).trim()).toBe("seed");
		expect(git(["log", "-1", "--format=%s"], islandRepo).trim()).toBe("seed");
	});
});
