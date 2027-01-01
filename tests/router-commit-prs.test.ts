// 组合入口测试（change durable-router-pr-gate 任务 3.1 + 3.2 串接，design D5 / D6；router-commit-prs.ts
// executeCommitAndPrs——批 D 在 router-done-gate / router-stage-gate 的调用边界）。
// 断言面：
// - 成功链路：提交落在检出 workbench/ 分支 → push → gh pr create → 互引 edit；返回 prs 可直接写
//   DispatchRecord.prs[]、text 双段留痕（提交 + PR）；
// - 随批测试⑥守卫拦截态：检出钩子拒绝 → ok=false、prs 空、守卫输出全文进 text、gh 未被调用；
// - 重试幂等链路：同计划重跑（产物已全在 HEAD → 跳过提交）+ existingPrs（同仓同分支 open → 复用 URL
//   跳过 create），prs 与首次一致、edit 照常补互引。
// 隔离纪律（任务书硬约束）：临时 bare 远端（file 路径）+ 假 gh（worktree-testkit 单源夹具）；不碰真实远端 /
// 真实 gh / 真实 ~/.pi/agent.worktrees。
import { chmodSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommitAndPrs } from "../durable-ext/router-commit-prs";
import { fakeGh, makePrTargets, type GhCall } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

const PLAN_MESSAGE = "feat: 分派产物落地\n\n多行说明。";

describe("executeCommitAndPrs（组合入口，批 D 调用边界）", () => {
	it("成功链路：提交落 workbench/ 分支 → push → create → edit；prs 可写、text 双段留痕", async () => {
		const { targets, fixture, worktreeRoot } = makePrTargets();
		const artifact = join(targets[0]!.wtPath, "artifact.md");
		writeFileSync(artifact, "产物\n", "utf-8");
		const calls: GhCall[] = [];
		const result = await executeCommitAndPrs(
			{
				plan: { files: [artifact], message: PLAN_MESSAGE },
				body: { entryName: "c.md", route: "quick_fix", message: PLAN_MESSAGE },
				worktrees: [{ repoRoot: fixture.mainRepoRoot, path: targets[0]!.wtPath, branch: targets[0]!.branch }],
			},
			{
				allowRoot: [fixture.mainRepoRoot, worktreeRoot],
				worktreeRoot,
				timeoutMs: 30_000,
				gitTimeoutMs: 30_000,
				ghTimeoutMs: 30_000,
				runGh: fakeGh({}, calls),
			},
		);
		expect(result.ok).toBe(true);
		// prs 可直接写 DispatchRecord.prs[]：repoRoot 取检出记录的主检出侧仓根（非 toplevel）；slug 取
		// 检出路径 basename（批 K 任务 10.3 ①：slug 第二参改传检出路径 toplevel——夹具临时目录不在真实
		// WORKTREE_ROOT 下，第一分支（dispatchWorktreeRoot 相等）不命中，落 basename 分支）
		expect(result.prs).toHaveLength(1);
		expect(result.prs[0]).toMatchObject({
			repo: basename(targets[0]!.wtPath),
			repoRoot: fixture.mainRepoRoot,
			branch: "workbench/d1-agent",
			phase: "work",
			state: "open",
		});
		// text 双段留痕：提交 + PR
		expect(result.text).toContain("提交留痕");
		expect(result.text).toContain("PR 留痕");
		expect(result.text).toContain("已创建 PR");
		// 互引 edit 已执行（单 PR 无兄弟段 → 写「仅此一张」）
		const edits = calls.filter((call) => call.args[1] === "edit");
		expect(edits).toHaveLength(1);
		expect(edits[0]!.bodyText).toContain("本条目仅此一张 PR。");
	});

	it("⑥ 守卫拦截：全文留痕、prs 空、gh 未被调用（按提交失败处置，reroute 素材齐备）", async () => {
		const { targets, fixture, worktreeRoot } = makePrTargets();
		const artifact = join(targets[0]!.wtPath, "artifact.md");
		writeFileSync(artifact, "产物\n", "utf-8");
		// 检出仓写拒绝钩子（守卫拦截形态：guard: 行在 stdout 最前面、细节在 stderr、exit 非 0）
		const hookPath = join(fixture.mainRepoRoot, ".git", "hooks", "pre-commit");
		writeFileSync(
			hookPath,
			"#!/bin/sh\necho \"guard: 本会话未碰过该文件，禁止夹带提交\"\necho \"hook detail: rejected by pre-commit\" >&2\nexit 1\n",
			"utf-8",
		);
		chmodSync(hookPath, 0o755);
		const calls: GhCall[] = [];
		const result = await executeCommitAndPrs(
			{ plan: { files: [artifact], message: PLAN_MESSAGE }, body: { entryName: "c.md", message: PLAN_MESSAGE } },
			{
				allowRoot: [fixture.mainRepoRoot, worktreeRoot],
				worktreeRoot,
				timeoutMs: 30_000,
				gitTimeoutMs: 30_000,
				ghTimeoutMs: 30_000,
				runGh: fakeGh({}, calls),
			},
		);
		expect(result.ok).toBe(false);
		expect(result.prs).toHaveLength(0);
		expect(result.text).toContain("提交失败（守卫拦截或 git 出错");
		expect(result.text).toContain("guard: 本会话未碰过该文件，禁止夹带提交");
		expect(result.text).toContain("rejected by pre-commit");
		expect(calls).toHaveLength(0);
	});

	it("重试幂等链路：产物已全在 HEAD（跳过提交）+ existingPrs open（跳过 create）→ prs 与首次一致", async () => {
		const { targets, fixture, worktreeRoot } = makePrTargets();
		const artifact = join(targets[0]!.wtPath, "artifact.md");
		writeFileSync(artifact, "产物\n", "utf-8");
		const input = {
			plan: { files: [artifact], message: PLAN_MESSAGE },
			body: { entryName: "c.md", route: "quick_fix", message: PLAN_MESSAGE },
			worktrees: [{ repoRoot: fixture.mainRepoRoot, path: targets[0]!.wtPath, branch: targets[0]!.branch }],
		};
		const opts = {
			allowRoot: [fixture.mainRepoRoot, worktreeRoot],
			worktreeRoot,
			timeoutMs: 30_000,
			gitTimeoutMs: 30_000,
			ghTimeoutMs: 30_000,
		};
		const firstCalls: GhCall[] = [];
		const first = await executeCommitAndPrs(input, { ...opts, runGh: fakeGh({}, firstCalls) });
		expect(first.ok).toBe(true);
		// 重试：同计划 + 首轮 prs 作为 existingPrs
		const retryCalls: GhCall[] = [];
		const retry = await executeCommitAndPrs(
			{ ...input, existingPrs: [{ ...first.prs[0]! }] },
			{ ...opts, runGh: fakeGh({}, retryCalls) },
		);
		expect(retry.ok).toBe(true);
		expect(retry.prs).toEqual(first.prs);
		// 提交层：无新 commit（already-committed 跳过）；PR 层：无 create 调用（复用），edit 照常补互引
		expect(retry.text).toContain("已提交过");
		expect(retryCalls.filter((call) => call.args[1] === "create")).toHaveLength(0);
		expect(retryCalls.filter((call) => call.args[1] === "edit")).toHaveLength(1);
	});
});
