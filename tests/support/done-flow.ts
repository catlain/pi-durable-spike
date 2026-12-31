// done 门集成流程夹具（change durable-router-owner-worker 批 R1：done 为请示后的完整收口链路）。
// 断言面对齐 specs/durable-router-orchestration「owner 报完成则检查产物、提交并收口核销」：
// 派单（owner 首响纯文本）→ owner 回报 done → GateRequest 信号提前唤醒 → gate 完成检查 →
// 路由回 doneApproveWithCommit([entryPath]) → 程序执行提交（临时 git 仓，router-commit.ts 全链路）→
// closeApprovedDispatch 收口 + 核销。cwd 须先经 makeGitBacklogEntry 建好条目与 git 仓。
// 独立成文件：owner-harness.ts 已近 shepherd 200 行阈值。
import { expect } from "vitest";
import { makeRoute, OWNER_HOLD, ownerReport } from "./owner-harness";
import { doneApproveWithCommit } from "./ruling-fixtures";
import { firstRoundSubmission } from "./scan-fixtures";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	openRouterHarness,
	runRoundsUntil,
	type RouterOpened,
} from "./router-harness";

/**
 * 派单 → owner 回报 done → 完成检查 approve + 提交 → 收口 closed 的完整流程。
 * entryPath = 条目绝对路径（提交计划 files 指向它）；核销断言（closeNote / 条目状态）由调用方做。
 * 返回 opened 供后续断言（调用方负责 harness.close(context)）。
 */
export async function dispatchThenApproveClose(
	cwd: string,
	file: string,
	entryPath: string,
	summary = "已修复",
	message = "test: 快速修复落地",
): Promise<RouterOpened> {
	const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
	const ownerResponse = { current: OWNER_HOLD };
	armRoute(opened, makeRoute(ownerResponse, "收到。", { current: doneApproveWithCommit([entryPath], message) }));
	await awaitSleepingRound(opened.harness, opened.taskId, 2);
	const dispatched = await dispatchOf(opened, file);
	expect(dispatched).toMatchObject({ status: "dispatched" });
	await ownerReport(opened, file, { status: "done", summary }, ownerResponse);
	await runRoundsUntil(opened.harness, opened.taskId, async () => (await dispatchOf(opened, file))?.status === "closed");
	return opened;
}
