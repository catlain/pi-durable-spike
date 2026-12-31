// POST /api/pr-check 端点测试（change durable-router-pr-gate 批 E §4.4；design D7）。
// 断言面（任务书随批测试 ⑤ / ⑥ 对应）：
// ⑤ 投递 SignalResult 五分支回显（delivered / duplicate 幂等 / closed / invalid / not_found）；
//    router 未接线（enabled=false / 无任务）→ 503、未入睡（terminal）→ 409 明确错误码；note 负载透传。
// ⑥ 提前唤醒直入 gate 先对账：PrCheck 键预接（第 3 轮入睡，键 pr-check@3）→ 端点投递 → 提前唤醒 →
//    gate 相位开头 reconcilePrStates 被调（假 gh 记录；先于请示裁决由 router-gate.ts 接线顺序保证——
//    reconcilePrStates 在 awaiting_gate 筛选 / resolveDispatch 之前）→ 对账结果写回后回睡。
// 五分支的 closed / invalid / not_found 经 vi.spyOn(harness, "signal") mock 返回值稳定构造
//（question-channel.test.ts:110 spyOn 先例）；delivered / 未接线 / 未入睡 / ⑥ 走真时序。
// 隔离纪律：MemoryStorage + 手动钟；HTTP 监听 listen(0) 临时端口（startPrCheckServer）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { setPrViewGh } from "../durable-ext/router-pr-seams";
import {
	awaitingMergeRecord,
	context,
	fakePrViewGh,
	openRoundWithPreset,
	presetDispatch,
	prRecord,
	restorePrReconcileFakes,
	startPrCheckServer,
} from "./support/pr-reconcile-testkit";
import { awaitSleeping, awaitSleepingRound, dispatchOf, openRouterHarness } from "./support/router-harness";
import { waitFor } from "./support/faux-chat";

/** POST /api/pr-check 的便捷调用（body 可带 note）。 */
function post(base: string, body?: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
	return fetch(`${base}/api/pr-check`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	}).then(async (res) => ({ status: res.status, payload: (await res.json()) as Record<string, unknown> }));
}

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
});

describe("POST /api/pr-check（durable-router-orchestration「合并后经端点提前唤醒对账」Scenario）", () => {
	it("⑤ 未接线（enabled=false）→ 503 明确错误码，不调 harness.signal", async () => {
		const opened = await openRouterHarness({ autoStart: false });
		await opened.harness.commit(async (tx) => {
			(await tx.doc(RouterDoc)).enabled = false;
		}, context);
		const signalSpy = vi.spyOn(opened.harness, "signal");
		const server = await startPrCheckServer(opened.harness);
		try {
			const res = await post(server.base);
			expect(res.status).toBe(503);
			expect(String(res.payload.error)).toContain("not wired");
			expect(signalSpy).not.toHaveBeenCalled();
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("⑤ 未入睡（任务 terminal）→ 409 明确错误码，不投递", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const signalSpy = vi.spyOn(opened.harness, "signal");
		const server = await startPrCheckServer(opened.harness);
		try {
			await opened.harness.abortTask(opened.taskId, context);
			await waitFor(async () => (await opened.harness.getTask(opened.taskId, context))?.state.status === "terminal");
			const res = await post(server.base);
			expect(res.status).toBe(409);
			expect(String(res.payload.error)).toContain("not sleeping");
			expect(signalSpy).not.toHaveBeenCalled();
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("⑤ delivered：任务 sleeping 且 PrCheck 键预接 → 200 + 提前唤醒；note 负载透传给 signal", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 预置 awaiting_merge 分派并推一轮入睡 → 第 3 轮入睡预接 PrCheck 键（键带代数 pr-check@3）
		setPrViewGh(fakePrViewGh({ state: "OPEN" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const signalSpy = vi.spyOn(opened.harness, "signal");
		const server = await startPrCheckServer(opened.harness);
		try {
			const res = await post(server.base, { note: "审查会话已在 GitHub 合并" });
			expect(res.status).toBe(200);
			expect(res.payload).toEqual({ status: "ok", result: "delivered" });
			expect(signalSpy).toHaveBeenCalledWith(
				opened.taskId,
				expect.objectContaining({ name: "workbench.pr-check" }),
				"pr-check@3",
				{ note: "审查会话已在 GitHub 合并" },
				context,
			);
			// ⑥ 提前唤醒直入 gate：signal 唤醒（时钟未到 until）→ 跳过扫描直入 gate 先对账 → 回睡
			await awaitSleepingRound(opened.harness, opened.taskId, 4);
			const record = await dispatchOf(opened, "c.md");
			expect(record).toMatchObject({ status: "awaiting_merge" });
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("⑥ 提前唤醒直入 gate 先对账：唤醒轮转的 reconcilePrStates 被调（gh pr view 记录）且对账结果写回", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		// 唤醒前把对账面换成记录型 MERGED 假 gh：唤醒轮转 gate 相位开头对账即被调（先于请示裁决——
		// 本轮无 awaiting_gate 请示，分派状态推进本身就是对账发生的判据）
		const ghCalls: string[] = [];
		setPrViewGh(
			fakePrViewGh({
				calls: ghCalls,
				state: "MERGED",
				mergedAt: "2026-12-31T11:00:00Z",
				mergeCommitOid: "d".repeat(40),
			}),
		);
		const server = await startPrCheckServer(opened.harness);
		try {
			const res = await post(server.base);
			expect(res.status).toBe(200);
			await awaitSleepingRound(opened.harness, opened.taskId, 4);
			// gate 相位开头对账发生：gh pr view 被调（提前唤醒不等 30 分钟周期）且 merged 写回
			expect(ghCalls).toContainEqual(`pr view ${prRecord().url} --json state,mergedAt,mergeCommit`);
			const record = await dispatchOf(opened, "c.md");
			expect(record?.prs?.[0]).toMatchObject({ state: "merged", mergedAt: "2026-12-31T11:00:00Z" });
			expect(record?.status).toBe("awaiting_merge");
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("⑤ duplicate 幂等 → 200（signal 返回 duplicate，同键重复投递）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		vi.spyOn(opened.harness, "signal").mockResolvedValue("duplicate");
		const server = await startPrCheckServer(opened.harness);
		try {
			const res = await post(server.base);
			expect(res.status).toBe(200);
			expect(res.payload).toEqual({ status: "ok", result: "duplicate" });
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("⑤ closed → 409（任务终止或槽位过期）；invalid → 400；not_found → 404（spyOn 稳定构造三分支回显）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const server = await startPrCheckServer(opened.harness);
		try {
			vi.spyOn(opened.harness, "signal").mockResolvedValue("closed");
			expect(await post(server.base)).toMatchObject({ status: 409 });
			vi.restoreAllMocks();
			vi.spyOn(opened.harness, "signal").mockResolvedValue("invalid");
			expect(await post(server.base)).toMatchObject({ status: 400 });
			vi.restoreAllMocks();
			vi.spyOn(opened.harness, "signal").mockResolvedValue("not_found");
			expect(await post(server.base)).toMatchObject({ status: 404 });
		} finally {
			vi.restoreAllMocks();
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("⑤ 非 string 的 note 原样透传 → schema 校验拒 → 400 invalid（fail-loud 不静默丢弃）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const server = await startPrCheckServer(opened.harness);
		try {
			const res = await post(server.base, { note: 123 });
			expect(res.status).toBe(400);
			expect(String(res.payload.error)).toContain("invalid");
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});
});
