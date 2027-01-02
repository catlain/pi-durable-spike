// PrCheck 唤醒键与 closed 清理重试测试（change durable-router-pr-gate 批 E §4.2 后半 / §4.3；
// design D7 / D11；从 router-pr-reconcile.test.ts 拆出——shepherd 200 行阈值，对账三态在前一文件）。
// 断言面：
// ④ sleeping signals 含 PrCheck 键（键带轮次代数 prCheckKey(gen)，存在 awaiting_merge 分派时预接；
//    无 awaiting_merge 不预接——PrCheck 键只按 awaiting_merge 分派预接；dispatched 分派对账走条目已
//    closed 判定，不发 PrCheck 键）；
// 4.2 后半：closed 且有未清理 worktrees[] 的分派补清（成功清空 worktrees 与 cleanupNote / 失败只写
//    cleanupNote 留痕不阻断、下一轮对账重试）。
// 隔离纪律同 router-pr-reconcile.test.ts（夹具假接缝单源 pr-reconcile-testkit）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPrViewGh, setPrWorktreeRemover } from "../durable-ext/router-pr-seams";
import {
	awaitingMergeRecord,
	context,
	fakePrViewGh,
	fakePrWorktreeRemover,
	openRoundWithPreset,
	presetDispatch,
	prRecord,
	restorePrReconcileFakes,
} from "./support/pr-reconcile-testkit";
import { awaitSleepingRound, dispatchOf, nextRound, openRouterHarness } from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
	cleanupTempDirs();
});

describe("sleeping signals 的 PrCheck 键（4.3，design D7）", () => {
	it("④ 有 awaiting_merge 分派：入睡预接 PrCheck 键（键带轮次代数 pr-check@3）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN" }));
		const { signals } = await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		expect(signals).toContainEqual({ signal: "workbench.pr-check", key: "pr-check@3" });
		await opened.harness.close(context);
	});

	it("④ 无 awaiting_merge 分派 → 不预接 PrCheck 键（PrCheck 键只按 awaiting_merge 分派预接；dispatched 分派对账走条目已 closed 判定，不发 PrCheck 键）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const { signals } = await openRoundWithPreset(opened, {
			status: "dispatched",
			reportSeq: 1,
		});
		expect(signals.some((s) => s.signal === "workbench.pr-check")).toBe(false);
		await opened.harness.close(context);
	});
});

describe("closed 分派清理重试 retryWorktreeCleanup（4.2 后半，design D11）", () => {
	it("成功：remover 被调（dispatchId + worktrees 全集）、worktrees 与 cleanupNote 清空", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const removerCalls: string[] = [];
		setPrWorktreeRemover(fakePrWorktreeRemover({ calls: removerCalls }));
		await presetDispatch(opened, {
			status: "closed",
			worktrees: [
				{ repoRoot: "/fake/main-repo", path: "/fake/wt/main", branch: "workbench/20261231-000000-aa-agent" },
			],
			cleanupNote: "上一次清理失败留痕（注入）",
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(removerCalls).toEqual(["c:1"]); // dispatchId = backlog 文件 basename 去 .md（c.md → c）
		const record = await dispatchOf(opened, "c.md");
		expect(record?.worktrees).toBeUndefined();
		expect(record?.cleanupNote).toBeUndefined();
		await opened.harness.close(context);
	});

	it("失败：cleanupNote 留痕（清理失败不阻断、下一轮对账重试）、worktrees 保留", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrWorktreeRemover(fakePrWorktreeRemover({ ok: false, text: "fake 清理失败（注入）：worktree remove 被占用" }));
		const worktrees = [
			{ repoRoot: "/fake/main-repo", path: "/fake/wt/main", branch: "workbench/20261231-000000-aa-agent" },
		];
		await presetDispatch(opened, { status: "closed", worktrees });
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.cleanupNote).toContain("fake 清理失败（注入）");
		expect(record?.worktrees).toEqual(worktrees);
		await opened.harness.close(context);
	});
});

describe("在途非 awaiting_merge 分派不进对账（4.5，design D1 Risks）", () => {
	it("dispatched 分派（条目非 closed，临时 cwd 无条目）→ 零 gh pr view 调用、分派状态不变", async () => {
		const cwd = tempDir("durable-signals-dispatched-");
		const opened = await openRouterHarness({ cwd }); // 临时目录无 .pi/backlog/ → readEntryStatus undefined
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ghCalls: string[] = [];
		setPrViewGh(fakePrViewGh({ calls: ghCalls }));
		await openRoundWithPreset(opened, { status: "dispatched", reportSeq: 1 });
		expect(ghCalls).toEqual([]);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "dispatched", reportSeq: 1 });
		expect(record?.closeNote).toBeUndefined();
		await opened.harness.close(context);
	});
});
