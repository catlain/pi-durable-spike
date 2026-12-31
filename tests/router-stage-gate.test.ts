// 阶段命令触发测试（change durable-router-owner-worker 批 R2 任务 6.11，design D15 ②③；durable-router-pr-gate
// 批 D §3.5：apply 链 verify approve 改走 PR 门禁——publisher 成功 → 告知 owner → awaiting_merge + prs 写回，
// 不再提交 /opsx-archive、不再收口核销；propose 链 /opsx-review 不变（回归））。
// 断言面对齐 specs/durable-router-orchestration（PR 门禁 + 阶段请示）：
// - apply 链：owner stage_done(apply) → gate 提交 /opsx-verify <change>（requestId
//   `router:stage:<file>:<seq>:apply:<round>`，展开文本 + 请示事实 + 输出契约）→ verify approve →
//   publisher 成功（夹具假实现，不真实 push / gh）→ 告知 owner（PR 已提、等待合并）→ 分派置
//   awaiting_merge + prs 写回（phase work）；不再提交 archive（router:stage:c.md:1:archive:* 不存在）、
//   不收口核销；
// - publisher 失败：失败全文投回 router（router:commit-failed:<file>:<seq>:<round>）、分派保持 awaiting_gate；
// - verify reject：标准裁决投 owner、分派回 dispatched、不触发 publisher。
// change 名的回退与通知两例见 router-stage-gate-change-name.test.ts（run5 缺口修复）；propose 链
//（/opsx-review）见 router-gate.test.ts；通用裁决（blocked / needs_user）不受本批影响。
// 夹具单源：裁决应答文本 support/ruling-fixtures.ts；请示样本 / 条目夹具 / 阶段命令路由 support/stage-gate-testkit.ts；
// 假 publisher support/publish-testkit.ts（openRouterHarness 默认注入，本文件覆盖定制失败注入）；
// 临时目录 support/temp-dir-testkit.ts。
// 隔离纪律：MemoryStorage + 手动钟 + 临时 cwd（.pi/backlog/ 条目夹具）。
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "./support/faux-chat";
import { OWNER_HOLD, ownerReport, transcriptText } from "./support/owner-harness";
import { setDispatchPublisher } from "../durable-ext/gate-publish";
import { expandCommand } from "../durable-ext/prompt-templates";
import { VERIFY_APPROVE, VERIFY_REJECT } from "./support/ruling-fixtures";
import { armRoute, awaitSleepingRound, context, dispatchOf, openRouterHarness } from "./support/router-harness";
import { fakeDispatchPublisher, type PublisherCall } from "./support/publish-testkit";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { APPLY_DONE, makeBacklogEntry, stageRoute } from "./support/stage-gate-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

describe("阶段命令触发（批 R2 任务 6.11，design D15 ②③；批 D §3.5 PR 门禁）", () => {
	it("apply 链：/opsx-verify approve → publisher 成功 → 告知 owner（PR 已提）→ awaiting_merge + prs 写回；不再提交 /opsx-archive、不收口核销", async () => {
		const cwd = tempDir("durable-stage-apply-");
		makeBacklogEntry(cwd, "c.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const calls: PublisherCall[] = [];
		setDispatchPublisher(fakeDispatchPublisher({ calls }));
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_APPROVE() }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", APPLY_DONE, ownerResponse);
		// verify 提交（requestId `router:stage:<file>:<seq>:apply:<round>`）：展开文本 + 请示事实 + 契约
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:apply:2", context)).toBeDefined();
		expect(routerText).toContain("【阶段命令 · 第 2 轮】backlog 条目 c.md 的 owner 已请示阶段完成（apply）");
		expect(routerText).toContain("验证（verify）");
		expect(routerText).toContain(expandCommand("/opsx-verify y", cwd).slice(0, 80));
		expect(routerText).toContain("submit_ruling");
		// verify approve → publisher（夹具假实现）成功：提交计划 + PR 语境原样入参
		await waitFor(async () => calls.length > 0);
		expect(calls[0]?.input.body?.entryName).toBe("c.md");
		expect(calls[0]?.input.body?.changeName).toBe("y");
		// 告知 owner（requestId 与普通裁决同键）：文本是「PR 已提、等待合并」（不再是进归档）
		const afterVerify = await dispatchOf(opened, "c.md");
		const ownerId = afterVerify!.ownerConversationId;
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【router 裁决 · 放行】"));
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("等待用户在 GitHub 审查与合并");
		// 分派置 awaiting_merge + prs 写回（phase work）；不再提交 archive、不收口核销
		await waitFor(async () => (await dispatchOf(opened, "c.md"))?.status === "awaiting_merge");
		const merged = await dispatchOf(opened, "c.md");
		expect(merged).toMatchObject({ status: "awaiting_merge", reportSeq: 1, gateAttemptedSeq: 1 });
		expect(merged?.gate).toMatchObject({ kind: "stage_done", stage: "apply" });
		expect(merged?.ruling).toBeUndefined();
		expect(merged?.prs).toEqual([expect.objectContaining({ phase: "work", state: "open" })]);
		expect(merged?.closeNote).toBeUndefined();
		// verify 通过后不再提交 /opsx-archive（archive requestId 不存在——归档改合并后对账触发，批 F §5）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:archive:2", context)).toBeUndefined();
		const routerText2 = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText2).not.toContain("归档（archive）");
		await opened.harness.close(context);
	});

	it("publisher 失败：失败全文投回 router（router:commit-failed 带轮次）、分派保持 awaiting_gate；不再触发 archive", async () => {
		const cwd = tempDir("durable-stage-pfail-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		setDispatchPublisher(fakeDispatchPublisher({ ok: false, text: "gh pr create 失败：网络不可达（注入失败全文）" }));
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_APPROVE() }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", APPLY_DONE, ownerResponse);
		await waitFor(async () => (await transcriptText(opened.harness, opened.conversationId)).includes("提交失败"));
		expect(await dispatchOf(opened, "c.md")).toMatchObject({
			status: "awaiting_gate",
			reportSeq: 1,
			gateAttemptedSeq: 1,
		});
		// 失败全文投回 router 会话（design D6 失败口径 = 既有 reroute）
		const reroute = await opened.storage.submissionByRequest(opened.conversationId, "router:commit-failed:c.md:1:2", context);
		expect(reroute).toBeDefined();
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("gh pr create 失败：网络不可达");
		// owner 不收裁决投回（失败投 router 重出计划，不是打回 owner）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:archive:2", context)).toBeUndefined();
		await opened.harness.close(context);
	});

	it("verify reject：标准裁决投 owner、分派回 dispatched、不触发 publisher", async () => {
		const cwd = tempDir("durable-stage-vreject-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const calls: PublisherCall[] = [];
		setDispatchPublisher(fakeDispatchPublisher({ calls }));
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, stageRoute(ownerResponse, { current: VERIFY_REJECT() }));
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
		expect(calls).toHaveLength(0);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:archive:2", context)).toBeUndefined();
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("理由：测试未跑通，先补验证。");
		await opened.harness.close(context);
	});
});
