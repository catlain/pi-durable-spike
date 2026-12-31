// router gate 相位测试（change durable-router-owner-worker §3：任务 3.10，design D6 / D13；
// 批 R2 任务 6.11，design D15 ②③：stage_done(propose) 走阶段命令触发——gate 向 router 会话提交
// /opsx-review <change> 的展开提示词 + 裁决提交方式尾段，router 跑完命令经 submit_ruling 提交裁决；
// 批 T 任务 6.20 改造，design D17：裁决不再喂「回答 JSON 文本」，夹具喂 submit_ruling 工具调用参数，
// 相位只读 doc.ruling（seq / 本轮锚定），三分支处置完成清空 ruling（理由经 note 留痕）；blocked /
// needs_user 仍走通用裁决输入（requestId `router:gate:…`）。
// 断言面：
// - 「owner 阶段完成请示 → gate 提交阶段命令 → 裁决投 owner」：命令展开文本（与用户敲同一命令一致）+
//   请示事实（请示类型 / 阶段 / 摘要 / 产物）+ 裁决提交方式尾段；approve / reject 投 owner
//   （`router:ruling:<file>:<seq>`）、分派回 dispatched、ruling 处置后清空；
// - 「router 未提交合格裁决」：不投 owner、记 gateAttemptedSeq、console.error 留痕；sleeping signals 不列
//   该请示 key、不自我重唤；下一周期轮转的重试是新的一次裁决 run（requestId 带轮次，不会被去重拿回旧结论）；
// - 「周期不被请示打乱」（design D13 ④）：提前唤醒的轮转不走扫描，回睡到原定的下一轮扫描时刻，轮次照常 +1。
// 通用裁决路径（blocked / needs_user）的覆盖见 router-gate-wake.test.ts（#2 blocked）与 router-relay.test.ts。
// 请示落在 router 运行期的唤醒路径见 router-gate-wake.test.ts。
// 隔离纪律：MemoryStorage + 手动钟；请示经 owner 的 report_to_router 真实写侧（两步法 requestOnce / ownerReport）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRoute, OWNER_HOLD, ownerReport, requestOnce, transcriptText } from "./support/owner-harness";
import { expandCommand } from "../durable-ext/prompt-templates";
import { DEFAULT_ROUTER_CWD } from "../durable-ext/router-doc";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { waitFor } from "./support/faux-chat";
import {
	awaitSleeping,
	awaitSleepingRound,
	armRoute,
	context,
	dispatchOf,
	nextRound,
	openRouterHarness,
	RULING_MALFORMED,
	rulingApprove,
	rulingReject,
} from "./support/router-harness";

const PROPOSE_DONE = {
	status: "stage_done",
	stage: "propose",
	summary: "四件套已起草",
	artifacts: ["/w/openspec/changes/x/proposal.md", "/w/openspec/changes/x/tasks.md"],
};

/** /opsx-review x 在测试 cwd 下的展开文本（与 gate 提交比对「命令展开一致」）。 */
const EXPANDED_REVIEW = expandCommand("/opsx-review x", DEFAULT_ROUTER_CWD);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("router gate 相位（durable-router-orchestration「阶段请示闭环」）", () => {
	it("stage_done(propose)：信号提前唤醒 → gate 提交 /opsx-review 阶段命令 → approve 放行投 owner、分派回 dispatched、ruling 清空；周期不被打乱", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const { record, before, after } = await requestOnce(opened, PROPOSE_DONE, { current: rulingApprove(1) });
		// 入睡前已预接「下一次请示」的键（dispatched 分派的首次请示 = #1；键带本次 sleeping 的轮次代数）
		expect(before.signals).toContainEqual({ signal: "workbench.gate-request", key: "c.md#1@2" });
		expect(record).toMatchObject({
			status: "dispatched",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			gate: { kind: "stage_done", stage: "propose", summary: "四件套已起草", artifacts: PROPOSE_DONE.artifacts },
			note: "四件套齐全，可以进入下一阶段。",
		});
		// 处置完成清空待处置裁决（design D17：防陈旧裁决被重放；裁决理由经 note 留痕）
		expect(record?.ruling).toBeUndefined();
		// gate 向 router 会话提交阶段命令（requestId `router:stage:<file>:<seq>:<stage>:<round>`）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:propose:2", context)).toBeDefined();
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("【阶段命令 · 第 2 轮】backlog 条目 c.md 的 owner 已请示阶段完成（propose）");
		expect(routerText).toContain("- 请示类型：stage_done");
		expect(routerText).toContain("- 阶段：propose");
		expect(routerText).toContain("- owner 摘要：四件套已起草");
		expect(routerText).toContain(`- 产物：${PROPOSE_DONE.artifacts.join("；")}`);
		// 命令展开文本逐字内嵌（spec「网页与程序派单的命令展开一致」）+ 裁决提交方式尾段（design D17）
		expect(routerText).toContain(EXPANDED_REVIEW.slice(0, 80));
		expect(routerText).toContain("submit_ruling");
		// 放行投 owner（requestId `router:ruling:<file>:<seq>`）：含下一步
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeDefined();
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【router 裁决 · 放行】"));
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("【router 裁决 · 放行】你对条目 c.md 的阶段请示已被 router 裁决：approve。");
		expect(ownerText).toContain("下一步：进入 apply：派 pv-executor 按 tasks.md 节执行。");
		// 周期不被请示打乱（design D13 ④）：提前唤醒的轮转不走扫描，回睡到原定的下一轮扫描时刻；轮次照常 +1
		expect(after.round).toBe(before.round + 1);
		expect(after.until).toBe(before.until);
		expect(routerText).not.toContain("【第 2 轮扫描】");
		await opened.harness.close(context);
	});

	it("reject 打回：裁决文本投 owner（含理由与「对同一阶段再次请示」）、分派回 dispatched", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(opened, PROPOSE_DONE, { current: rulingReject(1) });
		expect(record).toMatchObject({
			status: "dispatched",
			gateAttemptedSeq: 1,
			note: "tasks.md 缺测试任务，先补齐再请示。",
		});
		expect(record?.ruling).toBeUndefined();
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeDefined();
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【router 裁决 · 打回】"));
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("【router 裁决 · 打回】你对条目 c.md 的阶段请示已被 router 裁决：reject。");
		expect(ownerText).toContain("理由：tasks.md 缺测试任务，先补齐再请示。");
		expect(ownerText).toContain("对同一阶段再次经 report_to_router 请示；不要跳到下一阶段。");
		await opened.harness.close(context);
	});

	it("打回后 owner 补完再次请示：新 seq 的裁决照常落 doc 消费；两次请示的 requestId 与信号 key 互不碰撞", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		const ruling = { current: rulingReject(1) };
		armRoute(opened, makeRoute(ownerResponse, "收到。", ruling));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", PROPOSE_DONE, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({ status: "dispatched", note: ruling.current.reason });
		// 第二次请示（#2，artifacts 换新 change 路径供阶段命令取参）：裁决换成放行（seq 同步锚定 #2）
		ruling.current = rulingApprove(2);
		await ownerReport(
			opened,
			"c.md",
			{ status: "stage_done", stage: "propose", summary: "已补测试任务", artifacts: ["openspec/changes/x/tasks.md"] },
			ownerResponse,
		);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({
			status: "dispatched",
			reportSeq: 2,
			gateAttemptedSeq: 2,
			gate: { kind: "stage_done", stage: "propose", summary: "已补测试任务" },
			note: "四件套齐全，可以进入下一阶段。",
		});
		expect(record?.ruling).toBeUndefined();
		const ownerId = record!.ownerConversationId;
		for (const requestId of ["router:stage:c.md:1:propose:2", "router:stage:c.md:2:propose:3"]) {
			expect(await opened.storage.submissionByRequest(opened.conversationId, requestId, context)).toBeDefined();
		}
		for (const requestId of ["router:ruling:c.md:1", "router:ruling:c.md:2"]) {
			expect(await opened.storage.submissionByRequest(ownerId, requestId, context)).toBeDefined();
		}
		await opened.harness.close(context);
	});

	it("router 未提交合格裁决：console.error、不投 owner、记 gateAttemptedSeq；sleeping signals 不列该请示 key；下一周期重试是新的一次裁决 run", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ruling = { current: RULING_MALFORMED as string | ReturnType<typeof rulingApprove> };
		const { record, after } = await requestOnce(opened, PROPOSE_DONE, ruling);
		expect(record).toMatchObject({ status: "awaiting_gate", reportSeq: 1, gateAttemptedSeq: 1 });
		expect(record?.ruling).toBeUndefined();
		// console.error 显式留痕（design D17：「出口没交出合格品」的显式状态）
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("router 未提交合格裁决"));
		// 不自我重唤：唤醒过本次等待的键（c.md#1@2）不再列——残留 memo 不会让 router 立刻再转一圈
		expect(after.signals).not.toContainEqual({ signal: "workbench.gate-request", key: "c.md#1@2" });
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeUndefined();
		// 不自我重唤：残留的 #1 信号 memo 不会让 router 立刻再转一圈（仍睡在第 3 轮）
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect((await awaitSleeping(opened.harness, opened.taskId)).round).toBe(3);
		// 下一周期轮转重试：路由换成提交合格裁决——requestId 带轮次，是新的一次 run（不被去重拿回旧应答）
		ruling.current = rulingApprove(1);
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		const record2 = await dispatchOf(opened, "c.md");
		expect(record2).toMatchObject({ status: "dispatched", gateAttemptedSeq: 1, note: "四件套齐全，可以进入下一阶段。" });
		expect(record2?.ruling).toBeUndefined();
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("【阶段命令 · 第 2 轮】");
		expect(routerText).toContain("【阶段命令 · 第 3 轮】");
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:1:propose:3", context)).toBeDefined();
		await waitFor(async () => (await transcriptText(opened.harness, ownerId)).includes("【router 裁决 · 放行】"));
		await opened.harness.close(context);
	});
});
