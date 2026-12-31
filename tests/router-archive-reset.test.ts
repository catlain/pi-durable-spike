// 归档打回重置后的重请示链路（change durable-router-pr-gate 批 F 返修，design D9 补段；从
// router-archive-gate.test.ts 拆出——shepherd 200 行阈值 + 夹具形态不同：本文件走 scanSubmission
// 真实派单拿带回报写侧的 owner 会话（presetDispatch 的 router 占位无 report_to_router 工具面），
// 归档 gate 断言面仍在 router-archive-gate.test.ts 的 runArchiveRound 单源）。
// 断言面（design D9 补段闭环）：reject 打回重置 → owner 补正 → 重新 stage_done(apply) 请示能进
// gate（awaiting_gate + reportSeq 递增）——只断言请示面，不跑到 verify（verify 归 gate 裁决后）。
// 时序形态：第一轮入睡（派单，owner 首响 OWNER_HOLD）→ 覆盖注入假接缝 + 归档路由 → 预置全 merged
// change 分派（owner 用真实会话）→ 归档轮 reject 打回（dispatched / prs 清空）→ 切 makeRoute 响应面
// → ownerReport(stage_done apply) → gate 输入命中字符串 ruling 不裁决（留痕）→ 断言请示面。
// 隔离纪律：夹具默认注入假接缝，绝不真实 gh / fetch / push / 台账、绝不触碰真实 ~/.pi/agent.worktrees。
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchWorktreeRoot } from "../durable-ext/paths";
import { setArchiveGh, setReconcileGit } from "../durable-ext/router-pr-seams";
import { archiveRoute, fakeArchiveGh, fakeArchiveGit, mergedChangeRecord } from "./support/archive-gate-testkit";
import { context, presetDispatch, restorePrReconcileFakes, REPO_ROOT } from "./support/pr-reconcile-testkit";
import { makeRoute, OWNER_HOLD, ownerReport, type OwnerResponseFactory } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { awaitSleepingRound, dispatchOf, nextRound, openRouterHarness, type RouterOpened } from "./support/router-harness";
import { ARCHIVE_REJECT } from "./support/ruling-fixtures";

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
});

/** 外层仓 worktree 检出路径（与生产同一 dispatchWorktreeRoot 派生——纯字符串无 IO，不碰真实目录）。 */
const WT_PATH = dispatchWorktreeRoot("c");

/** 灌 makeRoute 响应面：owner 任务书分流到 ownerResponse（ownerReport 的工具调用生效）；gate 输入
 * 命中字符串 ruling → 纯文本不提交裁决（本链路只断言请示面，gate 留痕 mock 掉 console.error）。 */
function openRouteFor(opened: RouterOpened, ownerResponse: { current: OwnerResponseFactory }): void {
	opened.faux.setResponses(Array.from({ length: 60 }, () => makeRoute(ownerResponse, "收到。", { current: "（本轮不裁决）" })));
}

describe("归档打回重置后的重请示（批 F 返修，design D9 补段）", () => {
	it("打回重置后 owner 重新 stage_done(apply)：请示收进 awaiting_gate、reportSeq 递增（不跑到 verify）", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		// 真实派单拿带回报写侧的 owner 会话
		const ownerResponse = { current: OWNER_HOLD };
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		openRouteFor(opened, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ownerId = (await dispatchOf(opened, "c.md"))!.ownerConversationId;
		// 覆盖为归档前置形态（全 merged work PR + change route），owner 用真实会话；reject 打回重置
		setReconcileGit(fakeArchiveGit());
		setArchiveGh(fakeArchiveGh());
		opened.faux.setResponses(Array.from({ length: 60 }, () => archiveRoute(ARCHIVE_REJECT())));
		await presetDispatch(opened, {
			...mergedChangeRecord(),
			route: "change",
			changeName: "y",
			worktrees: [{ repoRoot: REPO_ROOT, path: WT_PATH, branch: "workbench/c-agent" }],
			ownerConversationId: ownerId,
		} as never);
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		let record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "dispatched" });
		expect(record?.prs).toBeUndefined();
		// owner 补正后重新请示：重灌 makeRoute 响应面（faux 队列 harness 级共享，中途换行为必须重灌）
		openRouteFor(opened, ownerResponse);
		await ownerReport(opened, "c.md", { status: "stage_done", stage: "apply", summary: "补正产物后重新请示" }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_gate" });
		expect(record?.reportSeq).toBe(2);
		await opened.harness.close(context);
	});
});
