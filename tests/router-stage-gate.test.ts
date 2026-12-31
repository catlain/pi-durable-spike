// 阶段命令触发测试（change durable-router-owner-worker 批 R2 任务 6.11，design D15 ②③）。
// 断言面对齐 specs/durable-router-orchestration「审查与收口阶段由 router 经真实命令运行」：
// - apply 链全流程：owner stage_done(apply) → gate 提交 /opsx-verify <change>（requestId
//   `router:stage:<file>:<seq>:apply:<round>`，展开文本 + 请示事实 + 输出契约）→ verify approve 投 owner
//   告知（归档由 router 运行，期间不动；分派保持 awaiting_gate）→ gate 继续提交 /opsx-archive <change>
//   （`router:stage:<file>:<seq>:archive:<round>`）→ archive approve = 事项完成 → 程序收口
//   （closeApprovedDispatch：分派 closed + 核销挂账条目 closeNote，router-close.ts）；
// - archive reject：独立 requestId `router:archive-rejected:<file>:<seq>:<round>` 投 owner 打回（免撞 verify
//   approve 已占用的裁决键）、分派回 dispatched；
// - verify reject：标准裁决投 owner、分派回 dispatched、不提交 archive。
// change 名的回退与通知两例见 router-stage-gate-change-name.test.ts（run5 缺口修复；2026-12-31 从本文件拆出，
// 两文件顶层 describe 标题相同、用例全名不变）；propose 链（/opsx-review）见 router-gate.test.ts；
// 通用裁决（blocked / needs_user）不受本批影响。
// 夹具单源：裁决应答文本 support/ruling-fixtures.ts；请示样本 / 条目夹具 / 阶段命令路由 support/stage-gate-testkit.ts；
// 临时目录 support/temp-dir-testkit.ts。
// 隔离纪律：MemoryStorage + 手动钟 + 临时 cwd（.pi/backlog/ 条目夹具供核销断言）。
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "./support/faux-chat";
import { OWNER_HOLD, ownerReport, transcriptText } from "./support/owner-harness";
import { expandCommand } from "../durable-ext/prompt-templates";
import { ARCHIVE_APPROVE, ARCHIVE_REJECT, VERIFY_APPROVE, VERIFY_REJECT } from "./support/ruling-fixtures";
import { armRoute, awaitSleepingRound, context, dispatchOf, openRouterHarness } from "./support/router-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { APPLY_DONE, makeBacklogEntry, stageRoute } from "./support/stage-gate-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("阶段命令触发（批 R2 任务 6.11，design D15 ②③）", () => {
	it("apply 链全流程：/opsx-verify approve → 告知 owner（归档归 router、分派保持 awaiting_gate）→ /opsx-archive approve → 程序收口 + 条目核销", async () => {
		const cwd = tempDir("durable-stage-apply-");
		makeBacklogEntry(cwd, "c.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_APPROVE() }, { current: ARCHIVE_APPROVE() }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", APPLY_DONE, ownerResponse);
		// verify 提交（requestId `router:stage:<file>:<seq>:apply:<round>`）：展开文本 + 请示事实 + 契约
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:apply:2", context)).toBeDefined();
		expect(routerText).toContain("【阶段命令 · 第 2 轮】backlog 条目 c.md 的 owner 已请示阶段完成（apply）");
		expect(routerText).toContain("验证（verify）");
		expect(routerText).toContain(expandCommand("/opsx-verify y", cwd).slice(0, 80));
		expect(routerText).toContain("submit_ruling");
		// verify approve 投 owner 告知（requestId 与普通裁决同键；gate 相位异步唤醒，状态断言在下方
		// waitFor 链上做——archive 在同轮 gate 内继续，读时可能已 closed）
		const afterVerify = await dispatchOf(opened, "c.md");
		const ownerId = afterVerify!.ownerConversationId;
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【router 裁决 · 放行】"));
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("下一步：进入归档：由 router 运行 /opsx-archive。");
		// archive 提交（requestId `router:stage:<file>:<seq>:archive:<round>`）→ approve → 程序收口 + 核销
		await waitFor(async () => (await dispatchOf(opened, "c.md"))?.status === "closed");
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:archive:2", context)).toBeDefined();
		const routerText2 = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText2).toContain("归档（archive）");
		expect(routerText2).toContain(expandCommand("/opsx-archive y", cwd).slice(0, 80));
		const closed = await dispatchOf(opened, "c.md");
		expect(closed).toMatchObject({ status: "closed", reportSeq: 1, gateAttemptedSeq: 1 });
		expect(closed?.gate).toMatchObject({ kind: "stage_done", stage: "apply" });
		expect(closed?.closeNote).toContain("已核销");
		await opened.harness.close(context);
	});

	it("archive reject：独立 requestId 投 owner 打回（补正后重新 stage_done(apply)）、分派回 dispatched", async () => {
		const cwd = tempDir("durable-stage-areject-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_APPROVE() }, { current: ARCHIVE_REJECT() }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", APPLY_DONE, ownerResponse);
		await waitFor(async () => (await transcriptText(opened.harness, opened.conversationId)).includes("【阶段命令 · 第 2 轮】"));
		const record = await dispatchOf(opened, "c.md");
		const ownerId = record!.ownerConversationId;
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("归档未通过"));
		expect(await dispatchOf(opened, "c.md")).toMatchObject({
			status: "dispatched",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			note: "归档门未过：Design Note 未复校。",
		});
		// 处置完成清空待处置裁决（design D17：理由经 note 留痕）
		expect((await dispatchOf(opened, "c.md"))?.ruling).toBeUndefined();
		// 打回走独立键（verify approve 已占用 router:ruling:<file>:<seq>，同键会被去重吞掉）
		expect(await opened.storage.submissionByRequest(ownerId, "router:archive-rejected:c.md:1:2", context)).toBeDefined();
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("已通过 verify，但 router 运行 /opsx-archive 归档未通过");
		expect(ownerText).toContain("对 apply 阶段再次经 report_to_router");
		await opened.harness.close(context);
	});

	it("verify reject：标准裁决投 owner、分派回 dispatched、不提交 archive", async () => {
		const cwd = tempDir("durable-stage-vreject-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_REJECT() }, { current: ARCHIVE_APPROVE() }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", APPLY_DONE, ownerResponse);
		const record = await dispatchOf(opened, "c.md");
		const ownerId = record!.ownerConversationId;
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【router 裁决 · 打回】"));
		expect(await dispatchOf(opened, "c.md")).toMatchObject({
			status: "dispatched",
			note: "测试未跑通，先补验证。",
		});
		expect((await dispatchOf(opened, "c.md"))?.ruling).toBeUndefined();
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:archive:2", context)).toBeUndefined();
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("理由：测试未跑通，先补验证。");
		await opened.harness.close(context);
	});
});
