// 场景 6「anchor ownership 的 abort 边界」测试（change durable-router-owner-worker 任务 5.3，批 I；
// 批 Q2 任务 6.7 清理：worker 形态专属用例「对 owner 会话停止不影响其 worker」随 WorkerDoc 删除——
// subagent 形态的父会话 abort 边界由 tests/subagent-abort.test.ts 承接）。
// 断言面对齐（盘点结论：现有 8 测试文件无任何 abort 用例，本文件补齐缺口）：
// - spec durable-router-orchestration Scenario「对 router 会话停止不影响常驻循环与在跑 owner」：
//   Conversation.abort()（非 background 变体）只中断 router 会话自身；router 常驻任务
//   （conversation-owned + background）与已派 owner（各自 background anchor 拥有的会话）不受影响
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { describe, expect, it } from "vitest";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import {
	awaitSleepingRound,
	armRoute,
	context,
	nextRound,
	openRouterHarness,
	routerRoute,
} from "./support/router-harness";
import { CLASSIFICATIONS_JSON } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { RouterDoc } from "../durable-ext/router-doc";

/** 任务 sleeping checkpoint 的 round（awaitSleepingRound 同款收窄形态，取值而非等待）。 */
async function sleepingRound(harness: Harness, taskId: TaskId): Promise<number | undefined> {
	const task = await harness.getTask(taskId, context);
	if (task?.state.status !== "sleeping") return undefined;
	const checkpoint = task.state.checkpoint;
	return typeof checkpoint === "object" && checkpoint !== null && !Array.isArray(checkpoint)
		? (checkpoint as { round: number }).round
		: undefined;
}

describe("场景 6 anchor ownership 的 abort 边界", () => {
	it("对 router 会话停止：只中断会话自身，常驻循环与在跑 owner 不受影响（spec「对 router 会话停止不影响常驻循环与在跑 owner」）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const record = doc?.dispatches["c.md"]!;
		const router = await opened.harness.conversation(opened.conversationId, context);
		const owner = await opened.harness.conversation(record.ownerConversationId, context);

		// background 边界：router 会话 ordinary scope 无 live 非 background 任务，waitForIdle 可 resolve
		const idleSettled = await Promise.race([
			router!.waitForIdle(context).then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
		]);
		expect(idleSettled).toBe(true);

		// 在跑 owner：submit 后不等待结算，立即对 router 会话 abort（「停止」按钮形态，非 background 变体）
		const ownerBusy = await owner!.submit({ type: "input", content: "继续推进。" }, context);
		const abortResult = await router!.abort(context);
		// 「停止」只及会话自身：撤销面为空（常驻任务与 owner 都在 background 边界外）
		expect(abortResult.withdrawn.length).toBe(0);

		// 在跑 owner 不受影响：run 正常结算（不被打断为 aborted）
		const ownerSettled = await ownerBusy.wait(context);
		expect(ownerSettled.status).toBe("done");

		// 常驻任务不受影响：仍 sleeping、checkpoint 轮次不变
		const task = await opened.harness.getTask(opened.taskId, context);
		expect(task?.state.status).toBe("sleeping");
		expect(await sleepingRound(opened.harness, opened.taskId)).toBe(2);

		// 常驻循环照常推进：推钟进入第 3 轮
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		await opened.harness.close(context);
	});
});
