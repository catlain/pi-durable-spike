// router 轮转驱动夹具（从 router-harness.ts 拆出——shepherd 行数阈值；change durable-router-pr-gate 批 B 接线
// 时按 test-file-split-recipe 搬家：函数体逐字不变，router-harness.ts re-export 保持既有 import 路径不变）。
// 时序纪律（design D13 ④）：提前唤醒的轮转不走扫描、回睡原定时刻，轮次号照常 +1——多轮断言用
// runRoundsUntil（条件驱动）；要「回报落在 router 已睡着」的确定时点用两步回报法（owner-harness.ts）。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import { waitFor } from "./faux-chat";

// 手动钟单源随轮转驱动族迁入本文件（router-harness.ts 改为引用；ESM live binding，两处看到同一 clock）。
let clock = Date.UTC(2026, 11, 30, 8);
export const nowClock = () => clock;
export const advanceClock = (to: number) => {
	clock = to;
};

/** 任务 checkpoint 的 round（非对象 / 无 round 返回 undefined；sleeping checkpoint = { phase, round }）。 */
export function checkpointRound(checkpoint: unknown): number | undefined {
	if (typeof checkpoint !== "object" || checkpoint === null || Array.isArray(checkpoint)) return undefined;
	const round = (checkpoint as { round?: unknown }).round;
	return typeof round === "number" ? round : undefined;
}

export type SleepingState = {
	readonly round: number;
	readonly until: number;
	/** sleeping 的提前唤醒键（{ signal: 信号名, key }；design D4 ② / D13 ②）。 */
	readonly signals: readonly { readonly signal: string; readonly key: string }[];
};

/** 等 router 任务进入 sleeping 且轮次满足 accept，返回 round / until / signals（断言用）。 */
async function waitSleeping(harness: Harness, taskId: TaskId, accept: (round: number) => boolean): Promise<SleepingState> {
	let observed: SleepingState | undefined;
	await waitFor(async () => {
		// getTask 返回非泛型 TaskRecord：checkpoint / until / signals 都是 JsonValue，收窄后再取
		const task = await harness.getTask(taskId, BACKGROUND_CONTEXT);
		if (task?.state.status !== "sleeping") return false;
		const round = checkpointRound(task.state.checkpoint);
		if (round === undefined || !accept(round)) return false;
		const state = task.state as { until?: number; signals?: { signal: string; key: string }[] };
		observed = { round, until: state.until ?? 0, signals: state.signals ?? [] };
		return true;
	});
	return observed!;
}

/** 等 router 任务进入 sleeping（任意轮次）并返回其状态；返回即一次轮转已结束的稳定态。 */
export async function awaitSleeping(harness: Harness, taskId: TaskId): Promise<SleepingState> {
	return waitSleeping(harness, taskId, () => true);
}

/** 等 router 任务进入第 expectRound 轮的 sleeping（checkpoint.round === expectRound），返回其状态。 */
export async function awaitSleepingRound(harness: Harness, taskId: TaskId, expectRound: number): Promise<SleepingState> {
	return waitSleeping(harness, taskId, (round) => round === expectRound);
}

/** 推进手动钟到当前 sleeping 的 until 之上并 resume，触发下一轮。 */
export async function nextRound(harness: Harness, taskId: TaskId): Promise<void> {
	const task = await harness.getTask(taskId, BACKGROUND_CONTEXT);
	const until = (task?.state as { until?: number } | undefined)?.until;
	if (task?.state.status !== "sleeping" || until === undefined) throw new Error("router task is not sleeping");
	advanceClock(until + 1);
	harness.resume();
}

/**
 * 连续推进周期轮转直到 predicate 为真（owner 回报 / 用户答复会提前唤醒 router，轮次号不再固定）：
 * 每圈先等任务 sleeping（轮转结束的稳定态）再判 predicate；不满足则推钟进下一周期、等本轮转结束
 * （checkpoint.round 越过推进前的值）。maxRounds 圈仍不满足 → 抛错（防死循环）。
 */
export async function runRoundsUntil(
	harness: Harness,
	taskId: TaskId,
	predicate: () => boolean | Promise<boolean>,
	maxRounds = 4,
): Promise<void> {
	for (let attempt = 0; attempt < maxRounds; attempt++) {
		const before = await awaitSleeping(harness, taskId);
		if (await predicate()) return;
		await nextRound(harness, taskId);
		await waitSleeping(harness, taskId, (round) => round > before.round);
	}
	await awaitSleeping(harness, taskId);
	if (!(await predicate())) throw new Error("runRoundsUntil: condition not reached");
}
