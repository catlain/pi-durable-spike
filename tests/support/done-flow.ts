// done 门集成流程夹具（change durable-router-owner-worker 批 R1：done 为请示后的裁决链路；
// durable-router-pr-gate 批 D §3.4：approve 不再收口——走 PR 门禁，publisher 成功后分派停在 awaiting_merge，
// 合并后收口归对账（批 F §5））。断言面对齐 specs/durable-router-orchestration「PR 门禁——提交落分支提 PR」：
// 派单（owner 首响纯文本）→ owner 回报 done → GateRequest 信号提前唤醒 → gate 完成检查 →
// 路由回 doneApproveWithCommit([entryPath]) → publisher（openRouterHarness 默认注入的假实现）成功 →
// awaiting_merge + prs 写回。真实组合入口的单测由批 C 覆盖（router-commit-prs.test.ts），本夹具不跑真实提交。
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
 * 派单 → owner 回报 done → 完成检查 approve + 提交计划 → publisher 成功 → awaiting_merge 的完整流程。
 * entryPath = 条目绝对路径（提交计划 files 指向它）；publisher 假实现的 prs 断言由调用方做（可先行覆盖注入）。
 * 返回 opened 供后续断言（调用方负责 harness.close(context)）。
 */
export async function dispatchThenApprovePublish(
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
	await runRoundsUntil(opened.harness, opened.taskId, async () => (await dispatchOf(opened, file))?.status === "awaiting_merge");
	return opened;
}
