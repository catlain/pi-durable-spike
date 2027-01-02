// done 门接缝用例（change durable-router-pr-gate 批 K 任务 10.1，verify Round 1 Unticked 重做）：
// owner 回报 done → router approve 附检出根绝对路径提交计划 → publisher 走真实生产链
// （setDispatchPublisher(executeCommitAndPrs)：真实 publishAndMarkAwaitingMerge + 真实 executeCommitPlan，
// **不注入 allowRoot**——done 链不再传，走 defaultAllowRoots() 生产双根）→ worktree 形态路径
// （dispatchClusterRoot(<id>) 派生）不被路径校验拒绝：断言 status awaiting_merge + prs[] 写回 +
// 留痕文本不含「不在允许根」。对照用例：主检出路径 + 检出内有同路径产物 → 映射到检出提交（D1 生产语义，
// change fix-router-commit-main-checkout-mapping 批 3 改写；原「直接落主检出 CLUSTER_ROOT」断言已被 D1/D5 禁止）。
// 修复前必红纪律：本文件先对未修复代码实跑（allowRootOf 单根不含两形态路径 → reroute 停 awaiting_gate），
// 红的运行命令与输出摘录见批 K 报告。
// 隔离纪律（任务书硬约束）：git / gh 走模块级假面（vi.mock，不真跑 git / gh）；existsSync 集合精确命中
// （validateRuling 的文件存在性探针放行纯字符串产物路径，其余路径原实现）；提交计划 files 纯字符串、
// 不建目录；绝不触碰真实 ~/.pi/agent.worktrees、不连 4173。
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DispatchRecord, WorktreeRecord } from "../durable-ext/dispatch-record";
import { setDispatchWorktreeBuilder } from "../durable-ext/dispatch-worktree";
import { setDispatchPublisher } from "../durable-ext/gate-publish";
import { executeCommitAndPrs } from "../durable-ext/router-commit-prs";
import { CLUSTER_ROOT, dispatchClusterRoot, dispatchWorktreeRoot, MAIN_REPO_ROOT } from "../durable-ext/paths";
import { makeGitBacklogEntry } from "./support/git-fixture";
import { singleNeedsDispatchSubmission } from "./support/scan-fixtures";
import { requestOnce } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { context, openRouterHarness } from "./support/router-harness";
import { fakeDispatchWorktreeBuilder } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

/** 用例派单 id（dispatchClusterRoot / dispatchWorktreeRoot 派生 worktree 形态路径用；纯字符串，不建目录）。 */
const DISPATCH_ID = "20261231-000000-seam";
/** 挂账条目名：dispatchIdOf(条目名) = DISPATCH_ID——repoSlug 第一分支的 dispatchId 与产物路径同源
 * （批 K 任务 10.3 ②：slug 命中外层仓分支的前提）。 */
const ENTRY_NAME = `${DISPATCH_ID}.md`;

/** 本文件的纯字符串产物路径集合（existsSync 假面对集合内路径放行——validateRuling 存在性探针）。 */
const seamArtifacts = vi.hoisted(() => new Set<string>());

const fakes = vi.hoisted(() => {
	const gitCalls: string[] = [];
	const ghCalls: string[] = [];
	const ok = { stdout: "", stderr: "" };
	const fakeGit = async (args: readonly string[], cwd: string) => {
		gitCalls.push(args.join(" "));
		// rev-parse --show-toplevel 回 cwd 自身（dirname(产物路径) 即仓根；两形态各自成立）
		if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { stdout: `${cwd}\n`, stderr: "" };
		// 检出分支带 workbench/ 前缀（worktree 形态的前缀断言用）
		if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "workbench/seam-agent\n", stderr: "" };
		if (args[0] === "status") return { stdout: " M artifact\n", stderr: "" };
		// origin/HEAD 解析成功（不走 manifest 回退）→ 默认分支 main，工作分支 ≠ main 可 push
		if (args[0] === "symbolic-ref") return { stdout: "origin/main\n", stderr: "" };
		// add / commit / push 等其余命令一律成功
		if (args[0] === "commit") return { stdout: "[workbench/seam-agent abc1234] test: 快速修复落地\n", stderr: "" };
		return ok;
	};
	const fakeGh = async (args: readonly string[]) => {
		ghCalls.push(args.join(" "));
		if (args[0] === "pr" && args[1] === "create") {
			return { stdout: "https://github.com/catlain/agent/pull/77\n", stderr: "" };
		}
		return ok;
	};
	return { gitCalls, ghCalls, fakeGit, fakeGh };
});

// 模块级假面（先例：tests/router-close.test.ts 的 vi.mock("node:os") 形态；自动提升、先于被测模块导入）
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		existsSync: (path: Parameters<typeof actual.existsSync>[0]) => {
			const text = typeof path === "string" ? path : String(path);
			return seamArtifacts.has(resolve(text)) || actual.existsSync(path);
		},
	};
});
vi.mock("../durable-ext/worktree-git", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/worktree-git")>();
	return { ...actual, defaultGit: fakes.fakeGit };
});
vi.mock("../durable-ext/router-pr-types", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-pr-types")>();
	return { ...actual, defaultGh: fakes.fakeGh };
});

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(() => {
	cleanupTempDirs();
	// 接缝恢复生产面（生产 = executeCommitAndPrs / 批 A 建立面）；用例各自覆盖
	setDispatchPublisher(undefined);
	setDispatchWorktreeBuilder(undefined);
	seamArtifacts.clear();
});

/** 通用流程：临时 cwd 夹具 → harness（scanSubmission 派 c.md）→ 覆盖生产接缝 → 两步回报 done +
 * approve 附纯字符串产物路径提交计划 → gate 裁决执行（真实 publisher 链）。返回分派记录。 */
async function runSeamCase(files: readonly string[], worktrees: readonly WorktreeRecord[]): Promise<DispatchRecord | undefined> {
	const cwd = tempDir("durable-done-seam-");
	makeGitBacklogEntry(cwd, ENTRY_NAME);
	files.forEach((file) => seamArtifacts.add(resolve(file)));
	const opened = await openRouterHarness({
		cwd,
		// 派 ENTRY_NAME（dispatchIdOf(条目名) = DISPATCH_ID，与产物路径的检出根同源）
		scanSubmission: firstRoundSubmission(singleNeedsDispatchSubmission(ENTRY_NAME)),
	});
	// 覆盖注入：publisher = 生产组合入口（真实 executeCommitPlan + push + PR 链，git / gh 已模块假面）；
	// 建立面记录带本用例检出记录（prs 的 repoRoot / slug 来源）
	setDispatchPublisher(executeCommitAndPrs);
	setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ worktrees: [...worktrees] }));
	const { record } = await requestOnce(
		opened,
		{ status: "done", summary: "已修复" },
		{
			current: {
				file: ENTRY_NAME,
				seq: 1,
				decision: "approve",
				reason: "产物核对通过。",
				commit: { files: [...files], message: "test: 快速修复落地" },
			},
		},
		ENTRY_NAME,
	);
	await opened.harness.close(context);
	return record;
}

describe("done 门接缝（批 K 任务 10.1：真实 publisher 链 + 生产允许根，verify Round 1 重做）", () => {
	it("worktree 形态：dispatchClusterRoot 派生的检出根绝对路径不被路径校验拒绝 → awaiting_merge + prs 写回", async () => {
		const artifact = join(dispatchClusterRoot(DISPATCH_ID), "pi-shared-utils", "artifact.md");
		// 外层仓产物：检出根自身（假 git toplevel 回 cwd → toplevel = dispatchWorktreeRoot(<id>)），
		// 覆盖 repoSlug 外层仓分支（批 K 任务 10.3 ②）；落在 WORKTREE_ROOT 下 → 前缀断言由假 git 的
		// workbench/ 分支名满足
		const outerArtifact = join(dispatchWorktreeRoot(DISPATCH_ID), "artifact.md");
		const record = await runSeamCase([artifact, outerArtifact], [
			{
				repoRoot: join(CLUSTER_ROOT, "pi-shared-utils"),
				path: join(dispatchClusterRoot(DISPATCH_ID), "pi-shared-utils"),
				branch: "workbench/seam-pi-shared-utils",
			},
			{
				repoRoot: MAIN_REPO_ROOT,
				path: dispatchWorktreeRoot(DISPATCH_ID),
				branch: "workbench/seam-agent",
			},
		]);
		expect(record).toMatchObject({ status: "awaiting_merge", reportSeq: 1, gateAttemptedSeq: 1 });
		expect(record?.ruling).toBeUndefined();
		// prs 写回：两仓产物在同一提交计划 → 两条（arrayContaining 不依赖顺序；repoRoot 取检出记录的
		// 主检出侧仓根；phase work / state open）
		expect(record?.prs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					repo: "pi-shared-utils",
					repoRoot: join(CLUSTER_ROOT, "pi-shared-utils"),
					branch: "workbench/seam-agent",
					phase: "work",
					state: "open",
					url: "https://github.com/catlain/agent/pull/77",
				}),
				expect.objectContaining({
					repo: "agent",
					repoRoot: MAIN_REPO_ROOT,
					branch: "workbench/seam-agent",
					phase: "work",
					state: "open",
					url: "https://github.com/catlain/agent/pull/77",
				}),
			]),
		);
		// 留痕不含「不在允许根」（verify Round 1 根因的回归断言）；不收口核销
		expect(record?.commit?.result ?? "").not.toContain("不在允许根");
		expect(record?.commit?.result).toContain("提交留痕");
		expect(record?.closeNote).toBeUndefined();
	});

	it("对照·主检出路径 + 检出内有产物 → 映射到检出提交（D1 生产语义；产物只在主检出侧的形态已被 D1 拒绝，由 router-commit-main-checkout-mapping.test.ts (b) 锁定）", async () => {
		const artifact = join(CLUSTER_ROOT, "seam-artifact.md");
		const checkout = dispatchClusterRoot(DISPATCH_ID);
		// 主检出路径按 record（repoRoot = CLUSTER_ROOT → path = 检出）映射到检出内同相对路径产物（existsSync 假面放行）
		seamArtifacts.add(join(checkout, relative(CLUSTER_ROOT, artifact)));
		const record = await runSeamCase([artifact], [
			{ repoRoot: CLUSTER_ROOT, path: checkout, branch: "workbench/seam-agent" },
		]);
		expect(record).toMatchObject({ status: "awaiting_merge", reportSeq: 1 });
		expect(record?.prs).toEqual([
			expect.objectContaining({
				repoRoot: CLUSTER_ROOT,
				branch: "workbench/seam-agent",
				phase: "work",
				state: "open",
				url: "https://github.com/catlain/agent/pull/77",
			}),
		]);
		// 提交实际落检出：留痕逐仓行以 toplevel（检出根）开头（PrRecord.repoRoot 按设计仍记主检出侧仓根，router-commit-prs.ts）
		expect(record?.commit?.result).toContain(`${checkout}:`);
		expect(record?.commit?.result ?? "").not.toContain("不在允许根");
	});
});
