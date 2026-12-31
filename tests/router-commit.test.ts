// 提交计划执行测试（change durable-router-owner-worker 批 R1 任务 6.10 ⑤，design D15 ⑤；router-commit.ts）。
// 断言面对齐 specs/durable-router-orchestration「完成检查通过后提交计划由程序执行」：
// - 合法计划在单仓内执行成功：git add + commit -F（message 落盘、不 push）；
// - 多仓分组：files 跨两个临时仓 → 各仓各一次提交（已成功的仓如实留痕）；
// - 路径非法整份拒绝：非绝对路径 / .. 穿越 / 允许根之外（缺省 ~/.pi/agent；测试注入临时 allowRoot）；
// - 文件不在任何 git 仓内 → 仓定位失败按提交失败处置；
// - 临时 msg 文件执行后清理。
// 隔离纪律：全部在临时目录内的 git 仓执行（无钩子，不触碰真实仓）；git 身份显式配置（git-fixture）。
import { chmodSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommitPlan, invalidPathReason, COMMIT_TIMEOUT_MS } from "../durable-ext/router-commit";
import { gitStatusClean, lastCommitSubject, makeGitBacklogEntry } from "./support/git-fixture";
import { spyGit } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

/** 临时目录登记（实现单源 tests/support/temp-dir-testkit.ts，afterEach 统一清理）。 */
const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("executeCommitPlan（提交计划由程序执行，design D15 ⑤）", () => {
	it("单仓合法计划：按文件定位仓、add + commit -F 成功，message 与 pathspec 正确、status 干净", async () => {
		const cwd = tempDir("durable-commit-single-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const result = await executeCommitPlan(
			{ files: [entryPath], message: "feat: 快速修复落地\n\n多行说明也安全。" },
			{ allowRoot: cwd, timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(true);
		expect(result.text).toContain(cwd);
		expect(lastCommitSubject(cwd)).toBe("feat: 快速修复落地\n\n多行说明也安全。".split("\n")[0]);
		expect(gitStatusClean(cwd)).toBe(true);
		// 临时 msg 文件已清理
		expect(existsSync(join(tmpdir(), "..", "durable-commit-"))).toBe(false);
	});

	it("多仓分组：files 跨两个临时仓 → 各仓各一次提交，留痕含两仓摘要", async () => {
		const repoA = tempDir("durable-commit-a-");
		const repoB = tempDir("durable-commit-b-");
		const fileA = makeGitBacklogEntry(repoA, "a.md");
		const fileB = makeGitBacklogEntry(repoB, "b.md");
		const result = await executeCommitPlan(
			{ files: [fileA, fileB], message: "test: 跨仓提交" },
			{ allowRoot: tmpdir(), timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(true);
		// 留痕 = 各仓根 + git 输出首行（含仓根路径与提交摘要）
		expect(result.text).toContain(repoA);
		expect(result.text).toContain(repoB);
		expect(result.text).toContain("root-commit");
	});

	it("路径非法整份拒绝：非绝对路径 / .. 穿越 / 允许根之外 → 不执行任何 git 命令", async () => {
		const cwd = tempDir("durable-commit-invalid-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const outside = tempDir("durable-commit-outside-");
		// 非绝对路径
		expect(invalidPathReason(".pi/backlog/c.md", cwd)).toContain("非绝对路径");
		// .. 穿越（字符串拼接构造含 .. 的路径——path.join 会把 .. 规范化掉）
		expect(invalidPathReason(`${join(cwd, "x")}\\..\\y`, cwd)).toContain("..");
		expect(invalidPathReason(`${cwd}/x/../y`, cwd)).toContain("..");
		// 允许根之外
		expect(invalidPathReason(join(outside, "z.txt"), cwd)).toContain("允许根");
		// 合法路径通过
		expect(invalidPathReason(entryPath, cwd)).toBeUndefined();
		// 整份拒绝执行：非法文件在计划里 → ok=false 且仓内无提交
		const result = await executeCommitPlan(
			{ files: [entryPath, ".pi/backlog/c.md"], message: "x" },
			{ allowRoot: cwd, timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(false);
		expect(result.text).toContain("提交计划路径非法");
		expect(lastCommitSubject(cwd)).toBe("");
	});

	it("pre-commit 钩子拒绝（守卫拦截形态）：钩子 stdout+stderr 全文进留痕、不产生提交（spec「提交失败（含守卫拦截）」）", async () => {
		const cwd = tempDir("durable-commit-hook-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		// 临时仓写拒绝钩子（守卫拦截形态：guard: 行在 stdout 最前面、细节在 stderr、exit 非 0）
		const hookPath = join(cwd, ".git", "hooks", "pre-commit");
		writeFileSync(
			hookPath,
			"#!/bin/sh\necho \"guard: 本会话未碰过该文件，禁止夹带提交\"\necho \"hook detail: rejected by pre-commit\" >&2\nexit 1\n",
			"utf-8",
		);
		chmodSync(hookPath, 0o755);
		const result = await executeCommitPlan(
			{ files: [entryPath], message: "test: 应被钩子拒绝" },
			{ allowRoot: cwd, timeoutMs: 30_000 },
		);
		expect(result.ok).toBe(false);
		// 守卫输出全文进留痕（不截断、不只有 message 行）——投回 router 会话据此重出计划
		expect(result.text).toContain("提交失败（守卫拦截或 git 出错");
		expect(result.text).toContain("guard: 本会话未碰过该文件，禁止夹带提交");
		expect(result.text).toContain("rejected by pre-commit");
		// 不产生提交
		expect(lastCommitSubject(cwd)).toBe("");
	});

	it("文件不在任何 git 仓内：仓定位失败按提交失败处置，留痕含失败原因", async () => {
		const bare = tempDir("durable-commit-bare-");
		mkdirSync(join(bare, "sub"), { recursive: true });
		const file = join(bare, "sub", "z.txt");
		writeFileSync(file, "内容\n", "utf-8");
		const result = await executeCommitPlan({ files: [file], message: "x" }, { allowRoot: bare, timeoutMs: 30_000 });
		expect(result.ok).toBe(false);
		expect(result.text).toContain("定位文件所在仓失败");
	});

	it("超时透传（批 I 任务 8.7 等价覆盖补锚）：runGit 收到的 timeoutMs = 注入值；缺省 = COMMIT_TIMEOUT_MS", async () => {
		const cwd = tempDir("durable-commit-timeout-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		// 注入：每个 git 调用（rev-parse 定位 / add / commit / status 校验）都带同一注入值
		const injected: { args: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }[] = [];
		const result = await executeCommitPlan(
			{ files: [entryPath], message: "feat: 超时注入" },
			{ allowRoot: cwd, timeoutMs: 1234, runGit: spyGit(injected) },
		);
		expect(result.ok).toBe(true);
		expect(injected.length).toBeGreaterThan(0);
		expect(injected.every((call) => call.timeoutMs === 1234)).toBe(true);
		// 缺省：不传 timeoutMs → COMMIT_TIMEOUT_MS（守卫钩子 vitest 段可能很慢，router-commit.ts:37）
		const defaulted: { args: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }[] = [];
		const entry2 = makeGitBacklogEntry(cwd, "d.md");
		const result2 = await executeCommitPlan(
			{ files: [entry2], message: "feat: 缺省超时" },
			{ allowRoot: cwd, runGit: spyGit(defaulted) },
		);
		expect(result2.ok).toBe(true);
		expect(defaulted.length).toBeGreaterThan(0);
		expect(defaulted.every((call) => call.timeoutMs === COMMIT_TIMEOUT_MS)).toBe(true);
	});
});
