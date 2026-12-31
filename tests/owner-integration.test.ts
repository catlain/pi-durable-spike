// owner 会话测试——集成类（change durable-router-owner-worker §4a：任务 4.1 / 4.6；批 R2 任务 6.11
// 改写挂载边界断言：OwnerReportExtension 从 SubagentExtension 拆出——router 不持回报写侧、持有 subagent
// 派发面；owner 两扩展都持有）。
// 断言面对齐 specs/durable-session-hierarchy：
// - 「owner 会话分诊」：instructions 注入 + 模型统一（design D9）+ 扩展挂载边界（design D15 ①②）；
// - done 集成：done 请示 → 完成检查 approve + 程序提交+提 PR → awaiting_merge（拒收再回报；批 D §3.4）；
// - 「分诊结论可查」：分诊答复留会话记录。
// 写侧断言（report_to_router 四形态 / 枚举收窄）见 owner-report.test.ts。
// 隔离纪律：MemoryStorage + 手动钟 + 临时 git 仓（done 集成），绝不触碰 ~/.pi/durable/workbench.sqlite。
import { afterEach, describe, expect, it } from "vitest";
import { OWNER_INSTRUCTIONS } from "../durable-ext/owner-instructions";
import { RouterDoc } from "../durable-ext/router-doc";
import { fauxAssistantMessage, waitFor } from "./support/faux-chat";
import { makeRoute, OWNER_HOLD, ownerReport, transcriptText } from "./support/owner-harness";
import { doneApproveWithCommit } from "./support/ruling-fixtures";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { makeGitBacklogEntry } from "./support/git-fixture";
import {
	awaitSleepingRound,
	armRoute,
	context,
	dispatchOf,
	openRouterHarness,
	runRoundsUntil,
} from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

/** 临时目录登记（done 集成用例的临时 cwd；实现单源 tests/support/temp-dir-testkit.ts，afterEach 统一清理）。 */
const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("owner 会话（durable-session-hierarchy §4.1）", () => {
	it("分诊 instructions 注入 owner 会话、模型统一（D9）；扩展拆分挂载边界（批 R2 任务 6.11：router 不持回报写侧、持有 subagent 派发面）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, makeRoute({ current: () => fauxAssistantMessage("收到。") }, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const record = doc?.dispatches["c.md"];
		expect(record).toBeDefined();
		// owner instructions 注入（任务 4.1 注入点：configure instructions）
		const owner = await opened.harness.conversation(record!.ownerConversationId, context);
		const ownerAgent = await owner!.agent(context);
		expect(ownerAgent.instructions).toBe(OWNER_INSTRUCTIONS);
		// 模型统一（design D9：doc.model 经 configure 传导到 owner 会话）
		expect(ownerAgent.model).toEqual(doc?.model);
		// 挂载边界（批 R2 任务 6.11 从 SubagentExtension 拆出 OwnerReportExtension）：
		// router 是调度面：不持有回报写侧（report_to_router），但持有 subagent 派发面（审查子代理由它派，design D15 ②）
		const routerConv = await opened.harness.conversation(opened.conversationId, context);
		const routerAgent = await routerConv!.agent(context);
		const routerExtensionNames = routerAgent.extensions.map((extension) => extension.name);
		expect(routerExtensionNames).not.toContain("workbench-owner-report");
		expect(routerExtensionNames).toContain("workbench-subagent");
		// owner 是执行面：两个扩展都持有（派环节子代理 + 回报 router，design D15 ①②）
		const ownerExtensionNames = ownerAgent.extensions.map((extension) => extension.name);
		expect(ownerExtensionNames).toContain("workbench-owner-report");
		expect(ownerExtensionNames).toContain("workbench-subagent");
		await opened.harness.close(context);
	});

	it("report done 写侧 → 分派 awaiting_gate（gate.kind=done）+ 信号唤醒 router → 完成检查 approve+提交+提 PR → awaiting_merge（不再收口）；awaiting_merge 拒收再回报", async () => {
		const cwd = tempDir("durable-owner-done-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。", { current: doneApproveWithCommit([entryPath]) }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", { status: "done", summary: "最小修复已落地并验证" }, ownerResponse);
		// done 是请示（批 R1 任务 6.10，design D15 ④）：分派 awaiting_gate + gate.kind=done，不直接收口
		const requested = await dispatchOf(opened, "c.md");
		expect(requested).toMatchObject({ status: "awaiting_gate", reportSeq: 1, gate: { kind: "done", summary: "最小修复已落地并验证" } });
		// router 会话收到完成检查输入（「完成检查」标记，requestId 带轮次）
		const gateSubmission = await opened.storage.submissionByRequest(opened.conversationId, "router:gate:c.md:1:2", context);
		expect(gateSubmission).toBeDefined();
		// approve + 提交计划 → publisher（夹具假实现）成功 → awaiting_merge + prs 写回（批 D §3.4，design D6：
		// 不再 closed——合并后收口归对账批 F；轮次随唤醒时点漂移，条件驱动断言）
		await runRoundsUntil(opened.harness, opened.taskId, async () => (await dispatchOf(opened, "c.md"))?.status === "awaiting_merge");
		const merged = await dispatchOf(opened, "c.md");
		expect(merged).toMatchObject({ status: "awaiting_merge", reportSeq: 1, note: "最小修复已落地并验证" });
		expect(merged?.prs).toEqual([expect.objectContaining({ phase: "work", state: "open" })]);
		// awaiting_merge 拒收 owner 请示（owner-report.ts 写侧，批 B）：再回报被拒绝——记录不变
		await ownerReport(opened, "c.md", { status: "stage_done", stage: "apply", summary: "再请示一次" }, ownerResponse);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({ status: "awaiting_merge", reportSeq: 1 });
		await opened.harness.close(context);
	});

	it("分诊可查：owner transcript 含任务书与分诊答复（结论留会话记录，spec「分诊结论可查」）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, makeRoute({ current: () => fauxAssistantMessage("分诊结论：走快速修复。") }, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const ownerId = doc!.dispatches["c.md"]!.ownerConversationId;
		// owner run 异步：等分诊答复落 transcript（ownerResponse 为纯文本应答）
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("分诊结论：走快速修复。"));
		const ownerTranscript = await transcriptText(opened.harness, ownerId);
		expect(ownerTranscript).toContain("派单 · 第 1 轮");
		expect(ownerTranscript).toContain("c.md");
		expect(ownerTranscript).toContain("分诊结论：走快速修复。");
		await opened.harness.close(context);
	});
});
