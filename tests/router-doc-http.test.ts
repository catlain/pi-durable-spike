// GET /api/router/doc 只读端点测试（change fix-router-reconcile-doc-close-gaps §4 任务 4.6，design D3）。
// 断言面（任务书随批测试四项 + 未命中路径细分）：
// ① GET /api/router/doc → 200，body 含 autoMerge / enabled / round / nextScanAt / archiveDirect 与
//    dispatches[file].status / closeNote / cleanupNote / prs（doc 原样 JSON，无包装层）；
// ② 非 GET（POST）→ 交回 404 路径（handler 返回 false；此处直跑 handler 断言 false）；
// ③ 未命中路径 → handleRouterDocRequest 返回 false（/api/router/other、/api/router/doc/extra）；
// ④ router 未接线（enabled=false 或 routerTaskId 缺）→ 503（判据 doc?.enabled !== true ||
//    doc.routerTaskId === undefined——不是「doc 不存在」，review B1）。
// 隔离纪律：openRouterHarness（MemoryStorage + 手动钟 + faux）+ 临时端口 listen(0) 直跑
// handleRouterDocRequest（先例 tests/router-auto-merge-http.test.ts 起法），不触碰真实 ~/.pi/durable/。
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Harness } from "@earendil-works/pi-durable";
import { handleRouterDocRequest } from "../durable-ext/router-doc-http";
import { RouterDoc } from "../durable-ext/router-doc";
import { presetDispatch, restorePrReconcileFakes } from "./support/pr-reconcile-testkit";
import { awaitSleepingRound, context, openRouterHarness } from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
	cleanupTempDirs();
});

/** 临时端口 HTTP server，直跑 handleRouterDocRequest（先例 startAutoMergeServer / startPrCheckServer）。 */
async function startDocServer(harness: Harness): Promise<{ base: string; close: () => Promise<void> }> {
	const server = createServer((req, res) => {
		void handleRouterDocRequest(req, res, { harness, context });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		close: async () => void (await new Promise<void>((resolve) => server.close(() => resolve()))),
	};
}

/** 可注入请求的假 res，验 handleRouterDocRequest 的直接返回值（未命中 → false 不写响应）。 */
function fakeRes() {
	const written: { status?: number; body?: string } = {};
	return {
		written,
		res: {
			writeHead: (status: number) => {
				written.status = status;
			},
			end: (body?: string) => {
				written.body = body;
			},
		} as unknown as import("node:http").ServerResponse,
	};
}

/** 构造 IncomingMessage 最小形态（handler 只读 method / url）。 */
function fakeReq(method: string, url: string): import("node:http").IncomingMessage {
	return { method, url } as unknown as import("node:http").IncomingMessage;
}

describe("GET /api/router/doc 只读端点（change fix-router-reconcile-doc-close-gaps 4.6，design D3）", () => {
	it("① GET /api/router/doc → 200，body 含 autoMerge / enabled / round / nextScanAt / archiveDirect 与 dispatches[file].status / closeNote / cleanupNote / prs", async () => {
		const cwd = tempDir("durable-doc-http-");
		const opened = await openRouterHarness({ cwd });
		try {
			// 预置一条带 closeNote / cleanupNote / prs 的分派（夹具直写，不经 gate 对账）
			await opened.harness.commit(async (tx) => {
				const d = await tx.doc(RouterDoc);
				d.autoMerge = true;
				d.archiveDirect = false;
				d.dispatches["c.md"] = {
					ownerConversationId: opened.conversationId,
					anchorTaskId: opened.taskId,
					round: 1,
					status: "closed",
					closeNote: "已由他方清偿（夹具）",
					cleanupNote: "清理失败留痕（夹具）",
					prs: [],
				};
			}, context);
			await awaitSleepingRound(opened.harness, opened.taskId, 2);
			const server = await startDocServer(opened.harness);
			try {
				const res = await fetch(`${server.base}/api/router/doc`);
				expect(res.status).toBe(200);
				const body = (await res.json()) as Record<string, unknown>;
				// 顶层字段齐备
				expect(body).toHaveProperty("autoMerge");
				expect(body).toHaveProperty("enabled");
				expect(body).toHaveProperty("round");
				expect(body).toHaveProperty("nextScanAt");
				expect(body).toHaveProperty("archiveDirect");
				expect(body.autoMerge).toBe(true);
				expect(body.archiveDirect).toBe(false);
				expect(body.enabled).toBe(true);
				// dispatches[file] 字段（status / closeNote / cleanupNote / prs）
				const dispatches = body.dispatches as Record<string, Record<string, unknown>>;
				expect(dispatches["c.md"]).toMatchObject({ status: "closed" });
				expect(dispatches["c.md"]?.closeNote).toContain("已由他方清偿（夹具）");
				expect(dispatches["c.md"]?.cleanupNote).toContain("清理失败留痕（夹具）");
				expect(Array.isArray(dispatches["c.md"]?.prs)).toBe(true);
				// body = doc 原样 JSON（与 harness.snapshot 的 JSON 串逐字相等——无包装层 / 无 snapshotAt）
				const snapshot = await opened.harness.snapshot(RouterDoc, context);
				expect(body).toEqual(JSON.parse(JSON.stringify(snapshot)));
			} finally {
				await server.close();
			}
		} finally {
			await opened.harness.close(context);
		}
	});

	it("② 非 GET（POST）→ handleRouterDocRequest 返回 false（交回 workbench 既有 404 路径）", async () => {
		const opened = await openRouterHarness();
		try {
			const { res, written } = fakeRes();
			const handled = await handleRouterDocRequest(fakeReq("POST", "/api/router/doc"), res, {
				harness: opened.harness,
				context,
			});
			expect(handled).toBe(false);
			// 未命中的 handler 不写响应（交回上层 404）
			expect(written.status).toBeUndefined();
		} finally {
			await opened.harness.close(context);
		}
	});

	it("③ 未命中路径 → handleRouterDocRequest 返回 false（/api/router/other、/api/router/doc/extra、/api/router/docx）", async () => {
		const opened = await openRouterHarness();
		try {
			for (const url of ["/api/router/other", "/api/router/doc/extra", "/api/router/docx", "/api/router", "/"]) {
				const { res } = fakeRes();
				const handled = await handleRouterDocRequest(fakeReq("GET", url), res, { harness: opened.harness, context });
				expect(handled, `路径 ${url} 不应被 doc 端点接管`).toBe(false);
			}
		} finally {
			await opened.harness.close(context);
		}
	});

	it("④ router 未接线（enabled=false）→ 503（判据 doc?.enabled !== true，不是「doc 不存在」）", async () => {
		// 未接线形态一：autoStart=false → ensureRouterSession 写 doc.enabled = false
		const unwired = await openRouterHarness({ autoStart: false });
		const server1 = await startDocServer(unwired.harness);
		try {
			const res = await fetch(`${server1.base}/api/router/doc`);
			expect(res.status).toBe(503);
			const payload = (await res.json()) as Record<string, unknown>;
			expect(String(payload.error)).toContain("not wired");
		} finally {
			await server1.close();
			await unwired.harness.close(context);
		}
	});

	it("④ router 未接线（routerTaskId 缺）→ 503（enabled=true 但 routerTaskId 被删）", async () => {
		const opened = await openRouterHarness();
		try {
			await opened.harness.commit(async (tx) => {
				const d = await tx.doc(RouterDoc);
				delete d.routerTaskId;
			}, context);
			const server = await startDocServer(opened.harness);
			try {
				const res = await fetch(`${server.base}/api/router/doc`);
				expect(res.status).toBe(503);
				const payload = (await res.json()) as Record<string, unknown>;
				expect(String(payload.error)).toContain("not wired");
			} finally {
				await server.close();
			}
		} finally {
			await opened.harness.close(context);
		}
	});
});
