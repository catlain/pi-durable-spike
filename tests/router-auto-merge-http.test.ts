// POST /api/router/auto-merge 端点测试（change durable-pr-review-gate 任务 5.1，design D6）。
// 断言面（任务书随批测试四例）：开→写 true / 关→写 false / 非法 body 400 / router 任务不存在 404；
// 另补实现校验链的先例档位：未接线 503、非 live 409（先例 router-pr-http.ts ⑤ 的接线档形态）。
// 隔离纪律：openRouterHarness（MemoryStorage + 手动钟 + faux）+ HTTP 监听 listen(0) 临时端口
// （startPrCheckServer 同款起法，直跑 handleAutoMergeRequest），不触碰真实 ~/.pi/durable/。
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import { handleAutoMergeRequest } from "../durable-ext/router-auto-merge-http";
import { RouterDoc } from "../durable-ext/router-doc";
import { context, openRouterHarness } from "./support/router-harness";

/** 临时端口 HTTP server，直跑 handleAutoMergeRequest（先例 startPrCheckServer）。 */
async function startAutoMergeServer(harness: Harness): Promise<{ base: string; close: () => Promise<void> }> {
	const server = createServer((req, res) => {
		void handleAutoMergeRequest(req, res, { harness, context });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		close: async () => void (await new Promise<void>((resolve) => server.close(() => resolve()))),
	};
}

/** POST /api/router/auto-merge 的便捷调用（body 可传原始字节，构造非法 UTF-8 用例）。 */
function post(base: string, body?: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
	const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" } };
	if (body instanceof Uint8Array) init.body = body as unknown as BodyInit;
	else if (body !== undefined) init.body = JSON.stringify(body);
	return fetch(`${base}/api/router/auto-merge`, init).then(async (res) => ({
		status: res.status,
		payload: (await res.json()) as Record<string, unknown>,
	}));
}

describe("POST /api/router/auto-merge（durable-pr-review-gate 任务 5.1，design D6）", () => {
	it("开：{ enabled: true } → 200 回显，RouterDoc.autoMerge 写 true", async () => {
		const opened = await openRouterHarness();
		const server = await startAutoMergeServer(opened.harness);
		try {
			const res = await post(server.base, { enabled: true });
			expect(res.status).toBe(200);
			expect(res.payload).toEqual({ status: "ok", autoMerge: true });
			const doc = await opened.harness.snapshot(RouterDoc, context);
			expect(doc?.autoMerge).toBe(true);
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("关：{ enabled: false } → 200 回显，RouterDoc.autoMerge 写 false（消费点口径 !== false = 关）", async () => {
		const opened = await openRouterHarness();
		const server = await startAutoMergeServer(opened.harness);
		try {
			const res = await post(server.base, { enabled: false });
			expect(res.status).toBe(200);
			expect(res.payload).toEqual({ status: "ok", autoMerge: false });
			const doc = await opened.harness.snapshot(RouterDoc, context);
			expect(doc?.autoMerge).toBe(false);
			expect(doc?.autoMerge !== false).toBe(false); // 关：审查相位消费点判false
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("非法 body → 400：非 JSON / 非法 UTF-8 / enabled 非 boolean / 缺 enabled 键", async () => {
		const opened = await openRouterHarness();
		const server = await startAutoMergeServer(opened.harness);
		try {
			// 非 JSON 文本（fetch 直传 body 字符串，绕 JSON.stringify）
			const bad = await fetch(`${server.base}/api/router/auto-merge`, { method: "POST", body: "not-json" });
			expect(bad.status).toBe(400);
			// 非法 UTF-8 字节（fatal 解码抛错，workbench body() 纪律 fail-loud）
			expect((await post(server.base, new Uint8Array([0xff, 0xfe, 0xfa]))).status).toBe(400);
			// enabled 非 boolean（字符串 "true" / 数字 1）
			expect((await post(server.base, { enabled: "true" })).status).toBe(400);
			expect((await post(server.base, { enabled: 1 })).status).toBe(400);
			// 缺 enabled 键（{}）
			expect((await post(server.base, {})).status).toBe(400);
			// 空 body
			expect((await post(server.base)).status).toBe(400);
			// 拒绝路径不写 doc：autoMerge 保持缺省（undefined，读取口径 !== false = 开）
			const doc = await opened.harness.snapshot(RouterDoc, context);
			expect(doc?.autoMerge).toBeUndefined();
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("router 任务不存在 → 404（routerTaskId 指向查无的任务，不静默成功）", async () => {
		const opened = await openRouterHarness();
		// 覆写 routerTaskId 为不存在的假任务 id（brand cast，仅构造「查无」形态）
		await opened.harness.commit(
			async (tx) => ((await tx.doc(RouterDoc)).routerTaskId = 999999999 as unknown as TaskId),
			context,
		);
		const server = await startAutoMergeServer(opened.harness);
		try {
			const res = await post(server.base, { enabled: false });
			expect(res.status).toBe(404);
			expect(String(res.payload.error)).toContain("not found");
			const doc = await opened.harness.snapshot(RouterDoc, context);
			expect(doc?.autoMerge).toBeUndefined(); // 404 路径不写 doc
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});

	it("未接线（enabled=false）→ 503 先例档；非 live（terminal）→ 409 先例档", async () => {
		// 未接线：autoStart=false + doc.enabled=false（先例 router-pr-http ⑤ 同款构造）
		const unwired = await openRouterHarness({ autoStart: false });
		await unwired.harness.commit(async (tx) => ((await tx.doc(RouterDoc)).enabled = false), context);
		const server1 = await startAutoMergeServer(unwired.harness);
		try {
			const res = await post(server1.base, { enabled: true });
			expect(res.status).toBe(503);
			expect(String(res.payload.error)).toContain("not wired");
		} finally {
			await server1.close();
			await unwired.harness.close(context);
		}
		// 非 live：任务 abort 到 terminal 后拒写（isWaiterGone 口径；running/sleeping 可写不断止损）
		const opened = await openRouterHarness();
		await opened.harness.abortTask(opened.taskId, context);
		const server2 = await startAutoMergeServer(opened.harness);
		try {
			const res = await post(server2.base, { enabled: false });
			expect(res.status).toBe(409);
			expect(String(res.payload.error)).toContain("not live");
		} finally {
			await server2.close();
			await opened.harness.close(context);
		}
	});
});
