// 阶段命令的 change 名：提取 → 回退 → 通知（change durable-router-owner-worker；run5 缺口修复，挂账 20261231-121143-51，
// design D15 修订 3 ①）。2026-12-31 从 router-stage-gate.test.ts 拆出（超 200 行目标线，用户裁决「超长测试文件必须拆」）；
// 两文件顶层 describe 标题相同，用例全名不变。
// 背景：run5 中用户答复转交后 owner 重新请示 stage_done(apply) 时 artifacts 为空——此前提取不到 change 名只留痕不通知，
// 分派永久卡 awaiting_gate。
// - 回退：首次请示的产物含 change 目录路径 → 写入分派留存的 changeName；之后请示 artifacts 为空时回退留存名，照常提交
//   `/opsx-verify <change>`，不发补齐产物的通知；
// - 无从得知（首次请示就没有 change 目录路径、分派无留存）：不提交阶段命令、不投裁决；先以独立 requestId
//   `router:notice:<file>:<seq>:<round>` 给 owner 发程序侧通知（要求带产物路径重新请示），再在同一提交里标记该 seq
//   已处理、分派回 dispatched、note 记原因——通知先投递后提交（标记后崩溃重放不得丢通知）。
// 其余阶段命令用例（apply 链 PR 门禁 / publisher 失败 / verify reject）见 router-stage-gate.test.ts（批 D §3.5）。
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "./support/faux-chat";
import { OWNER_HOLD, ownerReport, transcriptText } from "./support/owner-harness";
import { expandCommand } from "../durable-ext/prompt-templates";
import { VERIFY_APPROVE, VERIFY_REJECT } from "./support/ruling-fixtures";
import { armRoute, awaitSleepingRound, context, dispatchOf, openRouterHarness } from "./support/router-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { stageRoute } from "./support/stage-gate-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("阶段命令触发（批 R2 任务 6.11，design D15 ②③）", () => {
	it("change 名无从得知（首次请示 artifacts 就无 change 目录路径、分派无留存）：不投阶段命令 + 程序侧通知 owner 补齐产物重新请示 + 分派回 dispatched", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_APPROVE() }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(
			opened,
			"c.md",
			{ status: "stage_done", stage: "apply", summary: "apply 完成", artifacts: ["/w/src/a.ts"] },
			ownerResponse,
		);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({
			status: "dispatched",
			reportSeq: 1,
			gateAttemptedSeq: 1,
		});
		expect((await dispatchOf(opened, "c.md"))?.note).toContain("已通知 owner 带产物路径重新请示");
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:apply:2", context)).toBeUndefined();
		const ownerId = (await dispatchOf(opened, "c.md"))!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeUndefined();
		// 程序侧通知 owner 补齐产物重新请示（独立 requestId `router:notice:<file>:<seq>:<round>`；非 router 裁决）
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【程序侧通知 · 非 router 裁决 · 无需修改任何产物】"));
		expect(await opened.storage.submissionByRequest(ownerId, "router:notice:c.md:1:2", context)).toBeDefined();
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("重新请示同一阶段");
		expect(ownerText).not.toContain("【router 裁决");
		expect((await dispatchOf(opened, "c.md"))?.changeName).toBeUndefined();
		await opened.harness.close(context);
	});

	it("重新请示 artifacts 为空：回退分派留存的 changeName，照常运行阶段命令（run5 死锁缺口修复）", async () => {
		const cwd = tempDir("durable-stage-fallback-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		const verify = { current: VERIFY_REJECT() };
		armRoute(opened, stageRoute(ownerResponse, verify));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 第一次请示：产物含 change 目录路径 → 提取成功并写留存；verify 打回
		await ownerReport(opened, "c.md", { status: "stage_done", stage: "apply", summary: "apply 完成", artifacts: ["/w/openspec/changes/y/proposal.md"] }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({ status: "dispatched", reportSeq: 1, changeName: "y" });
		const ownerId = (await dispatchOf(opened, "c.md"))!.ownerConversationId;
		// 打回后重新请示：artifacts 为空（run5 实证形态）→ 回退留存的 change 名，照常提交 /opsx-verify y
		// 第二次请示 seq = 2：裁决同步锚定新序号（submit_ruling 按 seq 匹配 reportSeq）；verify approve →
		// publisher（夹具假实现）成功 → awaiting_merge（批 D §3.5：不再 closed，合护后收口归批 F）
		verify.current = VERIFY_APPROVE(2);
		await ownerReport(opened, "c.md", { status: "stage_done", stage: "apply", summary: "补修完成", artifacts: [] }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:2:apply:3", context)).toBeDefined();
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain(expandCommand("/opsx-verify y", cwd).slice(0, 80));
		expect(await opened.storage.submissionByRequest(ownerId, "router:notice:c.md:2:3", context)).toBeUndefined();
		expect(await dispatchOf(opened, "c.md")).toMatchObject({ status: "awaiting_merge", reportSeq: 2, changeName: "y" });
		await opened.harness.close(context);
	});
});
