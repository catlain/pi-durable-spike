// 提交落 worktree 检出测试（change durable-router-pr-gate 任务 3.1，design D5；router-commit.ts +
// router-commit-repo.ts）。断言面（随批测试①—④）：
// ① 允许根扩展：worktree 检出路径通过（提交落 workbench/ 分支、主检出分支不动）/ 主检出路径仍通过（旧口径
//   等价）/ 两根之外越界仍拒；
// ② workbench 前缀断言：检出分支不带前缀 → fail-loud 按提交失败处置（防误提交默认分支）；
// ③ 幂等重试（审查 M2）：工作区干净且产物全在分支 HEAD → 跳过 add / commit（spy 断言未调用）；
//   部分文件未在 HEAD → 正常提交；
// ④ SKIP_TESTS 注入（审查 M7）：junction 失败（nodeModulesLinked === false）仓 commit env 带
//   SKIP_TESTS=1 并留痕；联接正常仓不注入。
// 隔离纪律（任务书硬约束）：全部在临时目录内的 git 仓与 worktree 检出执行，worktreeRoot 注入临时目录，
// 绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees。
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommitPlan, invalidPathReason } from "../durable-ext/router-commit";
import { git, makeCheckout, makeSeededRepo, spyGit } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("executeCommitPlan · 允许根扩展与 worktree 提交（任务 3.1，design D5）", () => {
	it("① worktree 检出路径通过：提交落在 workbench/ 分支，主检出分支不动，repos 带分支与 toplevel", async () => {
		const root = tempDir("durable-commit-wt-");
		const mainRepo = makeSeededRepo(join(root, "main"), "main");
		const worktreeRoot = join(root, "worktrees");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "d1");
		const file = join(wtPath, "artifact.md");
		writeFileSync(file, "产物\n", "utf-8");
		const result = await executeCommitPlan(
			{ files: [file], message: "feat: 检出上的产物\n\n正文多行。" },
			{ allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(true);
		// 提交落在检出的 workbench/ 分支
		expect(git(["rev-parse", "--abbrev-ref", "HEAD"], wtPath).trim()).toBe("workbench/d1-agent");
		expect(git(["log", "-1", "--format=%s"], wtPath).trim()).toBe("feat: 检出上的产物");
		// 主检出分支没有新提交
		expect(git(["log", "-1", "--format=%s"], mainRepo).trim()).toBe("seed");
		// repos 结构（组合入口 push + 提 PR 的输入）
		expect(result.repos).toEqual([
			{ repoRoot: resolve(wtPath), branch: "workbench/d1-agent", action: "committed", summary: expect.any(String) },
		]);
	});

	it("① 主检出路径仍通过（旧口径等价）：单根 allowRoot 提交成功", async () => {
		const root = tempDir("durable-commit-main-");
		const mainRepo = makeSeededRepo(root, "master");
		const file = join(mainRepo, "f.md");
		writeFileSync(file, "内容\n", "utf-8");
		const result = await executeCommitPlan(
			{ files: [file], message: "fix: 主检出的旧口径提交" },
			{ allowRoot: mainRepo, worktreeRoot: join(root, "worktrees"), timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(true);
		expect(git(["log", "-1", "--format=%s"], mainRepo).trim()).toBe("fix: 主检出的旧口径提交");
	});

	it("① 两根之外越界仍拒：invalidPathReason 文案含全部允许根", async () => {
		const root = tempDir("durable-commit-out-");
		const inside = makeSeededRepo(join(root, "inside"), "main");
		const outside = tempDir("durable-commit-outside-");
		const reason = invalidPathReason(join(outside, "z.txt"), [inside, join(root, "worktrees")]);
		expect(reason).toContain("不在允许根");
		expect(reason).toContain(join(root, "worktrees"));
		const result = await executeCommitPlan(
			{ files: [join(outside, "z.txt")], message: "x" },
			{ allowRoot: [inside, join(root, "worktrees")], timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(false);
		expect(result.text).toContain("提交计划路径非法");
	});

	it("② 检出分支无 workbench/ 前缀 → fail-loud 按提交失败处置，检出上不产生提交", async () => {
		const root = tempDir("durable-commit-prefix-");
		const mainRepo = makeSeededRepo(join(root, "main"), "main");
		const worktreeRoot = join(root, "worktrees");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "d2", "hotfix/plain");
		const file = join(wtPath, "artifact.md");
		writeFileSync(file, "产物\n", "utf-8");
		const result = await executeCommitPlan(
			{ files: [file], message: "feat: 应被拒绝" },
			{ allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(false);
		expect(result.text).toContain("不带 workbench/ 前缀");
		expect(result.text).toContain("hotfix/plain");
		expect(git(["log", "-1", "--format=%s"], wtPath).trim()).toBe("seed");
	});
});

describe("executeCommitPlan · 幂等重试与 SKIP_TESTS 注入（审查 M2 / M7）", () => {
	it("③ 工作区干净且产物全在分支 HEAD → 跳过 add / commit（spy 断言未调用），action = already-committed", async () => {
		const root = tempDir("durable-commit-idem-");
		const mainRepo = makeSeededRepo(join(root, "main"), "main");
		const worktreeRoot = join(root, "worktrees");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "d3");
		const file = join(wtPath, "artifact.md");
		writeFileSync(file, "产物\n", "utf-8");
		const first = await executeCommitPlan(
			{ files: [file], message: "feat: 首次提交" },
			{ allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 },
		);
		expect(first.ok).toBe(true);
		// 重试同一计划（push / 提 PR 失败后的 reroute 形态）：幂等跳过，spy 断言 add / commit 未被调用
		const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
		const retry = await executeCommitPlan(
			{ files: [file], message: "feat: 首次提交" },
			{ allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000, runGit: spyGit(calls) },
		);
		expect(retry.ok).toBe(true);
		expect(retry.repos?.[0]).toMatchObject({ repoRoot: resolve(wtPath), branch: "workbench/d3-agent", action: "already-committed" });
		expect(calls.filter((call) => call.args[0] === "add")).toHaveLength(0);
		expect(calls.filter((call) => call.args[0] === "commit")).toHaveLength(0);
	});

	it("③ 部分文件未在 HEAD（新产物加入计划）→ 正常提交，全部产物落 HEAD", async () => {
		const root = tempDir("durable-commit-idem2-");
		const mainRepo = makeSeededRepo(join(root, "main"), "main");
		const worktreeRoot = join(root, "worktrees");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "d4");
		const fileA = join(wtPath, "a.md");
		writeFileSync(fileA, "A\n", "utf-8");
		await executeCommitPlan(
			{ files: [fileA], message: "feat: A" },
			{ allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 },
		);
		const fileB = join(wtPath, "b.md");
		writeFileSync(fileB, "B\n", "utf-8");
		const result = await executeCommitPlan(
			{ files: [fileA, fileB], message: "feat: A + B" },
			{ allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(true);
		expect(result.repos?.[0]?.action).toBe("committed");
		expect(git(["cat-file", "-e", `HEAD:a.md`], wtPath));
		expect(git(["cat-file", "-e", `HEAD:b.md`], wtPath));
	});

	it("④ junction 失败仓 commit 注入 SKIP_TESTS=1 并留痕；nodeModulesLinked = true 仓不注入", async () => {
		const root = tempDir("durable-commit-skip-");
		const mainRepo = makeSeededRepo(join(root, "main"), "main");
		const worktreeRoot = join(root, "worktrees");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "d5");
		const file = join(wtPath, "artifact.md");
		writeFileSync(file, "产物\n", "utf-8");
		const opts = { allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 };
		const failedCalls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
		const failed = await executeCommitPlan(
			{ files: [file], message: "feat: junction 失败仓" },
			{
				...opts,
				runGit: spyGit(failedCalls),
				worktrees: [
					{
						repoRoot: mainRepo,
						path: wtPath,
						branch: "workbench/d5-agent",
						nodeModulesLinked: false,
						junctionNote: "主检出无 node_modules",
					},
				],
			},
		);
		expect(failed.ok).toBe(true);
		const commitCall = failedCalls.find((call) => call.args[0] === "commit");
		expect(commitCall?.env?.SKIP_TESTS).toBe("1");
		expect(failed.text).toContain("SKIP_TESTS=1");
		expect(failed.text).toContain("主检出无 node_modules");
		// 对照：联接正常（nodeModulesLinked = true）→ 不注入
		writeFileSync(file, "产物 v2\n", "utf-8");
		const okCalls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
		const linked = await executeCommitPlan(
			{ files: [file], message: "feat: 联接正常仓" },
			{
				...opts,
				runGit: spyGit(okCalls),
				worktrees: [{ repoRoot: mainRepo, path: wtPath, branch: "workbench/d5-agent", nodeModulesLinked: true }],
			},
		);
		expect(linked.ok).toBe(true);
		expect(okCalls.find((call) => call.args[0] === "commit")?.env?.SKIP_TESTS).toBeUndefined();
		expect(linked.text).not.toContain("SKIP_TESTS=1");
	});
});
