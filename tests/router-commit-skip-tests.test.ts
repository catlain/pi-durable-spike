// 提交 SKIP_TESTS 注入测试（change durable-router-pr-gate 批 L 任务 11.2；按 test-file-split-recipe 从
// router-commit-worktree.test.ts 拆出——shepherd 200 行阈值：注入断言面独立成文，helper 单源 worktree-testkit）。
// 断言面（tasks 11.2 新口径「worktree 提交一律注入」，真机发现 6：coverage 债 20261231-234410-e2 58% < 90%
// 下不注入则钩子 ④ vitest 段必拦 → commit-failed 每 30 分钟死循环）：
// - junction 失败仓（nodeModulesLinked = false）注入 SKIP_TESTS=1 并留痕（审查 M7 行为同前）；
// - 联接成功仓（nodeModulesLinked = true）也注入，且提交说明含留痕行（④ 段豁免 / coverage 债条目号 /
//   测试门由 /opsx-verify 99.3 承接）；
// - 主检出仓无检出记录 → 不注入，提交说明不带留痕行。
// 隔离纪律（任务书硬约束）：全部在临时目录内的 git 仓与 worktree 检出执行，worktreeRoot 注入临时目录，
// 绝不触碰真实 ~/.pi/agent 主检出与 ~/.pi/agent.worktrees；spyGit 真执行（提交落盘 → git log 可断言）。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommitPlan } from "../durable-ext/router-commit";
import { git, makeCheckout, makeSeededRepo, spyGit } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("executeCommitPlan · SKIP_TESTS 注入（tasks 11.2：worktree 提交一律注入）", () => {
	it("junction 失败仓注入并留痕（行为同前）；联接成功仓也注入且提交说明含留痕行；主检出仓无记录不注入", async () => {
		const root = tempDir("durable-commit-skip-");
		const mainRepo = makeSeededRepo(join(root, "main"), "main");
		const worktreeRoot = join(root, "worktrees");
		const wtPath = makeCheckout(mainRepo, worktreeRoot, "d5");
		const file = join(wtPath, "artifact.md");
		writeFileSync(file, "产物\n", "utf-8");
		const opts = { allowRoot: [mainRepo, worktreeRoot], worktreeRoot, timeoutMs: 30_000 };
		// junction 失败（nodeModulesLinked = false）→ 注入 SKIP_TESTS=1，留痕注明联接失败原因（行为同前）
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
		expect(failedCalls.find((call) => call.args[0] === "commit")?.env?.SKIP_TESTS).toBe("1");
		expect(failed.text).toContain("SKIP_TESTS=1");
		expect(failed.text).toContain("主检出无 node_modules");
		// 联接成功（nodeModulesLinked = true）→ 也注入（新口径），提交说明含留痕行（spy 真执行已落盘）
		writeFileSync(file, "产物 v2\n", "utf-8");
		const okCalls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
		const linked = await executeCommitPlan(
			{ files: [file], message: "feat: 联接成功仓" },
			{
				...opts,
				runGit: spyGit(okCalls),
				worktrees: [{ repoRoot: mainRepo, path: wtPath, branch: "workbench/d5-agent", nodeModulesLinked: true }],
			},
		);
		expect(linked.ok).toBe(true);
		expect(okCalls.find((call) => call.args[0] === "commit")?.env?.SKIP_TESTS).toBe("1");
		const body = git(["log", "-1", "--format=%B"], wtPath);
		expect(body).toContain("feat: 联接成功仓");
		expect(body).toContain("SKIP_TESTS=1");
		expect(body).toContain("20261231-234410-e2");
		expect(body).toContain("/opsx-verify 99.3");
		// 主检出仓无检出记录 → 不注入（env 不带 SKIP_TESTS，提交说明不带留痕行）。
		// change fix-router-commit-main-checkout-mapping（任务 4.8 注释）：此后本段仅因未注入 mainRepoRoot（缺省真实
		// MAIN_REPO_ROOT ≠ 临时仓）才能过——注入后主检出路径走 D1 映射（worktrees 有 record 但检出内无产物 → 拒绝）
		// 或直落 commitRepoGroup D2 主检出断言；生产语义由 router-commit-main-checkout-mapping.test.ts 锁定。
		const mainFile = join(mainRepo, "main-artifact.md");
		writeFileSync(mainFile, "主检出产物\n", "utf-8");
		const mainCalls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
		const mainResult = await executeCommitPlan(
			{ files: [mainFile], message: "feat: 主检出仓" },
			{
				...opts,
				runGit: spyGit(mainCalls),
				worktrees: [{ repoRoot: mainRepo, path: wtPath, branch: "workbench/d5-agent", nodeModulesLinked: true }],
			},
		);
		expect(mainResult.ok).toBe(true);
		expect(mainCalls.find((call) => call.args[0] === "commit")?.env?.SKIP_TESTS).toBeUndefined();
		expect(git(["log", "-1", "--format=%B"], mainRepo)).not.toContain("SKIP_TESTS=1");
	});
});
