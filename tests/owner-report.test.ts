// owner 会话测试——report_to_router 写侧与阶段枚举收窄（change durable-router-owner-worker §4a：
// 任务 4.1 / 4.6；批 R2 任务 6.11 改写：stage 枚举收窄 explore / propose / apply，stage_done 只接受
// propose / apply——explore 不设门不请示，Round 3 F7 / F8）。
// 断言面对齐 specs/durable-session-hierarchy「owner 阶段请示与回报」：
// - stage_done / blocked / needs_user → 分派 awaiting_gate + 请示记录（kind / stage / summary / artifacts /
//   question）+ reportSeq 递增 + 同 commit 投信号；不再向 router 会话投 followUp；
// - stage_done 缺 stage 拒绝；stage_done(explore) 拒绝（explore 不设门——完成直接进 propose；期间阻塞 /
//   判不了以 stage=explore 发 blocked / needs_user）；stage 非法值（review 等归 router 侧的阶段）schema 层拒绝；
//   stage_done(propose) 的 gate 输入 requestId 为阶段命令契约 `router:stage:<file>:<seq>:<stage>:<round>`。
// 集成类用例（instructions 注入 / done 收口 / 分诊可查）见 owner-integration.test.ts。
// 时序：回报走两步法（ownerReport / requestOnce，夹具注释）——回报落在 router 已 sleeping 的确定时点；
// 需要分派稳定停在 awaiting_gate 的写侧断言用 RULING_MALFORMED（裁决回答缺块，gate 不投 owner）。
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { describe, expect, it } from "vitest";
import { makeRoute, OWNER_HOLD, ownerReport, requestOnce } from "./support/owner-harness";
import {
	awaitSleeping,
	awaitSleepingRound,
	armRoute,
	context,
	dispatchOf,
	openRouterHarness,
	RULING_MALFORMED,
} from "./support/router-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";

const MALFORMED = { current: RULING_MALFORMED };

describe("owner 会话（durable-session-hierarchy §4.1）", () => {
	it("report stage_done 写侧 → awaiting_gate + 请示记录 + reportSeq=1；裁决回答缺块时不投 owner、记 gateAttemptedSeq", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const artifacts = ["/w/openspec/changes/x/proposal.md", "/w/openspec/changes/x/tasks.md"];
		const { record } = await requestOnce(
			opened,
			{ status: "stage_done", stage: "propose", summary: "四件套已起草", artifacts },
			MALFORMED,
		);
		expect(record).toMatchObject({
			status: "awaiting_gate",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			note: "四件套已起草",
			gate: { kind: "stage_done", stage: "propose", summary: "四件套已起草", artifacts },
		});
		expect(record?.ruling).toBeUndefined();
		// router 会话收到阶段命令提交（requestId `router:stage:<file>:<seq>:<stage>:<round>`）；owner 未收到裁决
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:propose:2", context)).toBeDefined();
		expect(await opened.storage.submissionByRequest(record!.ownerConversationId, "router:ruling:c.md:1", context)).toBeUndefined();
		// 不再向 router 会话投「owner 回报」followUp（状态 doc 是唯一事实源，design D8）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "owner:report:c.md:1", context)).toBeUndefined();
		await opened.harness.close(context);
	});

	it("report stage_done 缺 stage → 工具拒绝：分派不变（dispatched、无请示序号），router 不被唤醒", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", { status: "stage_done", summary: "阶段做完了" }, ownerResponse);
		const record = (await dispatchOf(opened, "c.md"))!;
		expect(record).toMatchObject({ status: "dispatched" });
		expect(record.reportSeq).toBeUndefined();
		expect(record.gate).toBeUndefined();
		// 无信号投递：router 仍睡在第 2 轮（未提前唤醒）
		expect((await awaitSleeping(opened.harness, opened.taskId)).round).toBe(2);
		await opened.harness.close(context);
	});

	it("report stage_done(explore) → 工具拒绝（explore 不设门，Round 3 F7/F8）：分派不变，router 不被唤醒", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", { status: "stage_done", stage: "explore", summary: "取证完成" }, ownerResponse);
		const record = (await dispatchOf(opened, "c.md"))!;
		expect(record).toMatchObject({ status: "dispatched" });
		expect(record.reportSeq).toBeUndefined();
		expect(record.gate).toBeUndefined();
		expect((await awaitSleeping(opened.harness, opened.taskId)).round).toBe(2);
		await opened.harness.close(context);
	});

	it("report blocked / needs_user 的 stage 可为 explore（枚举收窄后仍接受）；stage 非法值被 schema 拒绝", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。", MALFORMED));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// blocked + stage=explore：合法（explore 期间阻塞以 stage=explore 请示）
		await ownerReport(
			opened,
			"c.md",
			{ status: "blocked", stage: "explore", summary: "取证被阻塞", question: "锚点文件不存在，怎么继续？" },
			ownerResponse,
		);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({
			status: "awaiting_gate",
			reportSeq: 1,
			gate: { kind: "blocked", stage: "explore", summary: "取证被阻塞" },
		});
		// stage 非法值（review 归 router 侧，不在枚举）：schema 层拒绝，工具不执行、分派不变
		await ownerReport(
			opened,
			"c.md",
			{ status: "blocked", stage: "review", summary: "非法阶段" },
			ownerResponse,
		);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({ status: "awaiting_gate", reportSeq: 1 });
		await opened.harness.close(context);
	});

	it("report blocked / needs_user 写侧 → awaiting_gate，请示记录带 owner 附带的问题", async () => {
		const blocked = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const first = await requestOnce(
			blocked,
			{ status: "blocked", summary: "依赖缺失", question: "pv-executor 不可用时改用哪种 worker？" },
			MALFORMED,
		);
		expect(first.record).toMatchObject({
			status: "awaiting_gate",
			gateAttemptedSeq: 1,
			gate: { kind: "blocked", summary: "依赖缺失", question: "pv-executor 不可用时改用哪种 worker？" },
		});
		await blocked.harness.close(context);

		const needsUser = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const second = await requestOnce(
			needsUser,
			{ status: "needs_user", summary: "取舍涉及既有决策", question: "review 环节由谁发起？" },
			MALFORMED,
		);
		expect(second.record).toMatchObject({
			status: "awaiting_gate",
			gateAttemptedSeq: 1,
			gate: { kind: "needs_user", summary: "取舍涉及既有决策", question: "review 环节由谁发起？" },
		});
		await needsUser.harness.close(context);
	});
});
