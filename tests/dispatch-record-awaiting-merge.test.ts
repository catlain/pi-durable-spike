// awaiting_merge 状态的完整性核对（change durable-router-pr-gate 任务 1.2 / 1.3，design D6 / D7 / D9）。
// 1.2：status 第五值 awaiting_merge——名额统计（非 closed 即活跃）覆盖新状态；WorktreeRecord / PrRecord /
//      DispatchRecord.worktrees / prs / cleanupNote 字段可用（类型级）。
// 1.3：RouterDoc.archiveDirect（写读）；PrCheck 信号（workbench.pr-check）与 prCheckKey（wakeKey 代数）。
// 约束 3（design D6 全路径核对）：owner-report 对 awaiting_merge 拒收并说明原因（形态同 closed 终态拒收）；
//      sleeping signals 不为 awaiting_merge 预接「下一次请示」键（不再收 owner 请示驱动）。
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { describe, expect, it, vi } from "vitest";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { RouterDoc } from "../durable-ext/router-doc";

// 本文件断言「上限 1」场景（awaiting_merge 占满名额 → 新条目派不出去）；默认常量 2 用 vi.mock 钉住 1
//（产品代码零改动；同 router-dispatch-cap 钉 1 的先例）。
vi.mock("../durable-ext/router-doc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-doc")>();
	return { ...actual, MAX_ACTIVE_DISPATCHES: 1 };
});
import { PrCheck, prCheckKey, wakeKey } from "../durable-ext/router-doc";
import type { DispatchRecord } from "../durable-ext/dispatch-record";
import { fauxAssistantMessage } from "./support/faux-chat";
import { OWNER_HOLD, makeRoute, ownerReport, transcriptText } from "./support/owner-harness";
import { RULING_MALFORMED } from "./support/ruling-fixtures";
import { firstRoundSubmission } from "./support/scan-fixtures";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	nextRound,
	openRouterHarness,
} from "./support/router-harness";

const QUIET_OWNER = { current: () => fauxAssistantMessage("收到。") };
const MALFORMED = { current: RULING_MALFORMED };

describe("awaiting_merge 状态完整性（durable-router-orchestration delta「提交后置 awaiting_merge」，design D6 / D7 / D9）", () => {
	it("类型级：DispatchRecord 接受 status=awaiting_merge 与 worktrees / prs / cleanupNote 新字段（任务 1.2）", () => {
		const record: DispatchRecord = {
			ownerConversationId: 1 as ConversationId,
			anchorTaskId: 1 as TaskId,
			round: 1,
			status: "awaiting_merge",
			worktrees: [
				{ repoRoot: "/r", path: "/w", branch: "workbench/20261231-aa-agent" },
				{ repoRoot: "/r2", path: "/w2", branch: "workbench/20261231-aa-pi-backlog", nodeModulesLinked: true },
				{ repoRoot: "/r3", path: "/w3", branch: "workbench/20261231-aa-x", nodeModulesLinked: false, junctionNote: "联接失败" },
			],
			prs: [
				{
					repo: "pi-backlog",
					repoRoot: "/r2",
					branch: "workbench/20261231-aa-pi-backlog",
					phase: "work",
					number: 7,
					url: "https://github.com/catlain/pi-backlog/pull/7",
					state: "merged",
					mergedAt: "2026-12-31T00:00:00Z",
					mergeCommit: "abc1234",
				},
			],
			cleanupNote: "清理失败留痕",
		};
		expect(record.status).toBe("awaiting_merge");
		expect(record.worktrees?.[2]).toMatchObject({ nodeModulesLinked: false, junctionNote: "联接失败" });
		expect(record.prs?.[0]).toMatchObject({ phase: "work", state: "merged", number: 7 });
	});

	it("名额统计把 awaiting_merge 算活跃（非 closed 即活跃）：上限 1 时新 needs_dispatch 条目派不出去", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		// 预置一条 awaiting_merge 分派（owner / anchor 借 router 自身 id 占位——名额判定只看 status，不触达 owner）
		await opened.harness.commit(async (tx) => {
			const d = await tx.doc(RouterDoc);
			d.dispatches["z.md"] = {
				ownerConversationId: opened.conversationId,
				anchorTaskId: opened.taskId,
				round: 1,
				status: "awaiting_merge",
			};
		}, context);
		armRoute(opened, makeRoute(QUIET_OWNER, "收到。", { current: RULING_MALFORMED }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 名额被 awaiting_merge 占用（MAX 钉 1）：本轮 c.md 只写分类结论、不建 owner
		expect(doc?.dispatches["c.md"]).toBeUndefined();
		expect(doc?.dispatches["z.md"]).toMatchObject({ status: "awaiting_merge" });
		expect(doc?.classifications["c.md"]).toMatchObject({ category: "needs_dispatch", round: 1 });
		await opened.harness.close(context);
	});

	it("owner-report 拒收 awaiting_merge 并说明原因（design D6：不再收 owner 请示驱动；形态同 closed 终态拒收）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。", MALFORMED));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// owner 首次回报落 awaiting_gate（seq=1）后，程序侧把分派翻 awaiting_merge（提交落分支、PR 已提）
		await ownerReport(opened, "c.md", { status: "done", summary: "第一份回报" }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		await opened.harness.commit(async (tx) => {
			const d = await tx.doc(RouterDoc);
			const rec = d.dispatches["c.md"];
			if (rec !== undefined) rec.status = "awaiting_merge";
		}, context);
		// 该状态下的回报被拒收：不递增 reportSeq、状态不变、拒因写明 awaiting_merge 语义
		await ownerReport(opened, "c.md", { status: "done", summary: "再报一次" }, ownerResponse);
		const record = (await dispatchOf(opened, "c.md"))!;
		expect(record.status).toBe("awaiting_merge");
		expect(record.reportSeq).toBe(1);
		const text = await transcriptText(opened.harness, record.ownerConversationId);
		expect(text).toContain("回报被拒绝");
		expect(text).toContain("awaiting_merge");
		await opened.harness.close(context);
	});

	it("sleeping signals 不为 awaiting_merge 预接「下一次请示」键（design D6；awaiting_gate 时仍预接）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。", MALFORMED));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", { status: "stage_done", stage: "propose", summary: "阶段完成" }, ownerResponse);
		const after = await awaitSleepingRound(opened.harness, opened.taskId, 3);
		// awaiting_gate（裁决缺块保持）时入睡前预接下一次请示键（既有口径不变）
		expect(after.signals).toContainEqual({ signal: "workbench.gate-request", key: "c.md#2@3" });
		// 程序侧翻 awaiting_merge → 下一轮入睡不再预接其请示键（同 router-relay 先例：nextRound 推进到下一周期）
		await opened.harness.commit(async (tx) => {
			const d = await tx.doc(RouterDoc);
			const rec = d.dispatches["c.md"];
			if (rec !== undefined) rec.status = "awaiting_merge";
		}, context);
		await nextRound(opened.harness, opened.taskId);
		const fourth = await awaitSleepingRound(opened.harness, opened.taskId, 4);
		expect(
			fourth.signals.some((s) => s.signal === "workbench.gate-request" && s.key.startsWith("c.md#")),
		).toBe(false);
		await opened.harness.close(context);
	});

	it("1.3：PrCheck 信号（workbench.pr-check）与 prCheckKey（wakeKey 代数）；archiveDirect 可写读（缺省关由读侧兜）", async () => {
		expect(PrCheck.name).toBe("workbench.pr-check");
		expect(prCheckKey(3)).toBe(wakeKey("pr-check", 3));
		expect(prCheckKey(3)).toBe("pr-check@3");
		expect(PrCheck.key(prCheckKey(3))).toMatchObject({ signal: "workbench.pr-check", key: "pr-check@3" });
		const opened = await openRouterHarness({ autoStart: false });
		await opened.harness.commit(async (tx) => {
			(await tx.doc(RouterDoc)).archiveDirect = true;
		}, context);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.archiveDirect).toBe(true);
		await opened.harness.close(context);
	});
});
