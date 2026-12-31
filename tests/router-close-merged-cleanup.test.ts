// 合并后收口的同轮清理与名额释放测试（change durable-router-pr-gate 批 G §6.2；design D11 / D6）。
// 断言面（任务书随批测试 ④⑤ 对应）：
// ④ 同轮清理：收口 commit 落定后 removeDispatchWorktreesViaSeam 被调（入参 dispatchId + worktrees 数）
//    → 成功清空 worktrees / cleanupNote；失败只写 cleanupNote、保留 worktrees（不改 closed），下一轮
//    gate 对账 retryWorktreeCleanup 兜底清空（成功面重注入）；
// ⑤ 名额释放：两条 awaiting_merge 占满 MAX_ACTIVE_DISPATCHES（2，真实常量）→ 轮 2 dispatch 相位 e.md
//    不派（slots = 0）→ gate 对账收口两条（closed 不计入名额统计，router-dispatch.ts 非 closed 计数）
//    → 轮 3 dispatch 相位 e.md 派出。
// 时序形态：第一轮入睡 → 预置 → writeScanSubmission + nextRound 两段推进（扫描结论直写 doc.scanSubmission，
// design D17；writeScanSubmission 的 round 现取 doc.round = 下一轮轮次）。隔离纪律：homedir 重定向
// （vi.mock node:os，全局层零真实读）；清理走 pr-reconcile-testkit 的 fakePrWorktreeRemover 记录面，
// 绝不触碰真实 ~/.pi/agent.worktrees；派单面走 router-harness 默认假 builder / 假 publisher。
import { afterEach, afterAll, describe, expect, it, vi } from "vitest";
import type { DispatchRecord, WorktreeRecord } from "../durable-ext/dispatch-record";
import { dispatchWorktreeRoot } from "../durable-ext/paths";
import { RouterDoc } from "../durable-ext/router-doc";
import {
	fakePrWorktreeRemover,
	MERGED_AT,
	MERGE_COMMIT_OID,
	presetDispatch,
	prRecord,
	restorePrReconcileFakes,
} from "./support/pr-reconcile-testkit";
import { setPrWorktreeRemover } from "../durable-ext/router-pr-seams";
import { fauxAssistantMessage } from "./support/faux-chat";
import { makeRoute } from "./support/owner-harness";
import type { ScanSubmissionPayload } from "./support/scan-fixtures";
import { writeScanSubmission } from "./support/scan-submission";
import { awaitSleepingRound, nextRound } from "./support/router-rotation";
import { armRoute, context, dispatchOf, openRouterHarness } from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const fs = await import("node:fs");
	const path = await import("node:path");
	const home = fs.mkdtempSync(path.join(actual.tmpdir(), "durable-close-cleanup-home-"));
	return { ...actual, homedir: () => home };
});

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

afterAll(async () => {
	const { homedir } = await import("node:os");
	const fs = await import("node:fs");
	fs.rmSync(homedir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** owner 收到任务书只回确认文本（不回报，断言时点确定；cap / refill 先例同形）。 */
const QUIET_OWNER = { current: () => fauxAssistantMessage("收到。") };

/** 全 merged work PR 记录（终态直预——收口判定只看 prs 终态，不经 gh 查询）。 */
function mergedWorkPr() {
	return { ...prRecord(), state: "merged" as const, mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID };
}

/** 外层仓 worktree 检出记录夹具（与生产同源派生路径，纯字符串无 IO）。 */
function worktreeOf(dispatchId: string): WorktreeRecord {
	return { repoRoot: "/fake/main-repo", path: dispatchWorktreeRoot(dispatchId), branch: `workbench/${dispatchId}-agent` };
}

/** ⑤ 的扫描提交载荷：单条 e.md needs_dispatch（轮 2 名额占满不派、轮 3 收口释放后补派）。 */
const E_SUBMISSION: ScanSubmissionPayload = {
	classifications: [{ file: "e.md", category: "needs_dispatch", note: "无人认领" }],
	toDispatch: [{ file: "e.md", reason: "名额已释放补位", route: "quick_fix", triageReason: "单文件可本地验证" }],
};

describe("收口后同轮清理与名额释放（批 G §6.2，design D11 / D6）", () => {
	it("④ 同轮清理成功：收口后 remover 被调（dispatchId + worktrees 数）→ worktrees / cleanupNote 清空", async () => {
		const cwd = tempDir("durable-close-cleanup-ok-");
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const calls: string[] = [];
		setPrWorktreeRemover(fakePrWorktreeRemover({ calls }));
		await presetDispatch(opened, {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "quick_fix",
			prs: [mergedWorkPr()],
			worktrees: [worktreeOf("c")],
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "closed" });
		expect(calls).toEqual(["c:1"]); // dispatchIdOf("c.md") = "c"，单条 worktree
		expect(record?.worktrees).toBeUndefined();
		expect(record?.cleanupNote).toBeUndefined();
		await opened.harness.close(context);
	});

	it("④ 清理失败：cleanupNote 留痕、worktrees 保留、分派仍 closed；下一轮 retryWorktreeCleanup 兜底清空", async () => {
		const cwd = tempDir("durable-close-cleanup-fail-");
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrWorktreeRemover(fakePrWorktreeRemover({ ok: false, text: "guard: worktree 清理失败（注入）" }));
		await presetDispatch(opened, {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "quick_fix",
			prs: [mergedWorkPr()],
			worktrees: [worktreeOf("c")],
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.cleanupNote).toContain("worktree 清理失败（注入）");
		expect(record?.worktrees).toHaveLength(1); // 保留——下一轮对账重试（design D11）
		// 下一轮：重注入成功面 → retryWorktreeCleanup 兜底清空
		const retryCalls: string[] = [];
		setPrWorktreeRemover(fakePrWorktreeRemover({ calls: retryCalls }));
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		const after = await dispatchOf(opened, "c.md");
		expect(after?.worktrees).toBeUndefined();
		expect(after?.cleanupNote).toBeUndefined();
		expect(retryCalls).toEqual(["c:1"]);
		await opened.harness.close(context);
	});

	it("⑤ 名额释放：两条 awaiting_merge 占满（轮 2 e.md 不派）→ 收口释放名额 → 轮 3 e.md 派出", async () => {
		const cwd = tempDir("durable-close-cap-");
		const opened = await openRouterHarness({ cwd });
		armRoute(opened, makeRoute(QUIET_OWNER, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 预置两条 awaiting_merge 占满 MAX_ACTIVE_DISPATCHES = 2（真实常量；quick_fix 全 merged 终态直预）
		await presetDispatch(opened, {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "quick_fix",
			prs: [mergedWorkPr()],
		});
		await opened.harness.commit(async (tx) => {
			const d = await tx.doc(RouterDoc);
			d.dispatches["d.md"] = {
				ownerConversationId: opened.conversationId,
				anchorTaskId: opened.taskId,
				round: 1,
				status: "awaiting_merge",
				reportSeq: 1,
				route: "quick_fix",
				prs: [mergedWorkPr()],
			} as unknown as DispatchRecord;
		}, context);
		// 轮 2：dispatch 相位名额占满（slots = 0）→ e.md 不派；gate 相位对账收口两条（closed 释放名额）
		await writeScanSubmission(opened, E_SUBMISSION);
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.dispatches["c.md"]).toMatchObject({ status: "closed" });
		expect(doc?.dispatches["d.md"]).toMatchObject({ status: "closed" });
		expect(doc?.dispatches["e.md"]).toBeUndefined(); // 名额被占：轮 2 不派（占满语义前半）
		// 轮 3：closed 不计入名额统计（slots = 2）→ e.md 补派（释放语义后半）
		await writeScanSubmission(opened, E_SUBMISSION);
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		const e = await dispatchOf(opened, "e.md");
		expect(e).toMatchObject({ status: "dispatched", route: "quick_fix" });
		await opened.harness.close(context);
	});
});
