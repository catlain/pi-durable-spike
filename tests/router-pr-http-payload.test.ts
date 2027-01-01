// POST /api/pr-check 负载口径测试（change durable-router-pr-gate 批 L 任务 11.1；从 router-pr-http.test.ts
// 拆出——shepherd 200 行阈值，先例 router-done-gate-seam.test.ts 独立断言面成文）。断言面（tasks 11.1 用例清单）：
// - {} body（合法 JSON 但无 note 键）→ 按无负载处理 delivered（与空 body / 非法 JSON 同口径，signal payload = {}）；
// - { note: 123 } / { note: null } 透传给 schema 判 invalid → 400（fail-loud 行为不变，不静默丢弃）。
// 隔离纪律同 router-pr-http.test.ts：MemoryStorage + 手动钟 + listen(0) 临时端口（startPrCheckServer）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPrViewGh } from "../durable-ext/router-pr-seams";
import {
	awaitingMergeRecord,
	context,
	fakePrViewGh,
	openRoundWithPreset,
	prRecord,
	restorePrReconcileFakes,
	startPrCheckServer,
} from "./support/pr-reconcile-testkit";
import { awaitSleepingRound, openRouterHarness } from "./support/router-harness";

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

describe("POST /api/pr-check 负载口径（tasks 11.1：{} 按无负载 / 非 string note 透传 invalid）", () => {
	it("{} body（合法 JSON 但无 note 键）→ 按无负载处理 delivered，signal payload = {}（与空 body 同口径）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const signalSpy = vi.spyOn(opened.harness, "signal");
		const server = await startPrCheckServer(opened.harness);
		try {
			const res = await post(server.base, {});
			expect(res.status).toBe(200);
			expect(res.payload).toEqual({ status: "ok", result: "delivered" });
			expect(signalSpy).toHaveBeenCalledWith(
				opened.taskId,
				expect.objectContaining({ name: "workbench.pr-check" }),
				"pr-check@3",
				{},
				context,
			);
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("{ note: 123 } / { note: null } 透传 → schema 校验拒 → 400 invalid（fail-loud 行为不变）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const server = await startPrCheckServer(opened.harness);
		try {
			expect(await post(server.base, { note: 123 })).toMatchObject({ status: 400 });
			expect(String((await post(server.base, { note: 123 })).payload.error)).toContain("invalid");
			expect(await post(server.base, { note: null })).toMatchObject({ status: 400 });
			expect(String((await post(server.base, { note: null })).payload.error)).toContain("invalid");
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});
});
