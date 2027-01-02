// RouterDoc 只读 HTTP 端点（change fix-router-reconcile-doc-close-gaps §2，design D3；实现放本独立
// 模块——workbench.ts 已超 shepherd 200 行阈值，只留一行分发，形态照 router-auto-merge-http.ts 先例）。
// GET /api/router/doc：让主会话可核「Router 现在怎么看」——`harness.snapshot(RouterDoc, context)`
// 已做 delta 重放一次（返回现值），**原样 JSON 透传**（无包装、无 snapshotAt：加包装都要读方剥离层）。
// 命中判定 `method GET + /api/router/doc + 3 段`，非 GET / 未命中 → return false（交回 workbench 既有
// 404 路径）。router 未接线（`doc?.enabled !== true || doc.routerTaskId === undefined`，判据逐字同
// `router-auto-merge-http.ts` / `router-pr-http.ts` 既有端点——**不是** `doc === undefined`：
// `RouterDoc.initial()` 使 snapshot 几乎永不为 undefined，enabled=false 时 doc 仍在）→ 503 明确错误码
// （不返回 200 空态，免把「未接线」与「无分派」混淆）；接线 → 200 回 `doc` 原样 JSON。
// Non-Goals（design D3）：不做鉴权（只绑 127.0.0.1，与既有端点同边界）、不做 query 过滤（全量快照
// 足够）、不写 doc、不投信号（纯只读）。整体 try/catch → 500（处理器不向调用方抛出）。
// 测试经临时端口 listen(0) 直跑本处理器（先例 tests/router-auto-merge-http.test.ts 起法）。
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { RouterDoc } from "./router-doc.ts";

export type RouterDocHttpDeps = {
	readonly harness: Harness;
	readonly context: Context;
};

const json = (res: import("node:http").ServerResponse, status: number, payload: unknown): void => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
};

/**
 * RouterDoc 只读路由（§2）。命中 GET /api/router/doc 时写响应并返回 true（调用方不再处理）；
 * 未命中（含非 GET）返回 false。处理器自带错误兜底（503 / 500），不向调用方抛出。
 */
export async function handleRouterDocRequest(
	req: import("node:http").IncomingMessage,
	res: import("node:http").ServerResponse,
	deps: RouterDocHttpDeps,
): Promise<boolean> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const parts = url.pathname.split("/").filter(Boolean);
	if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "router" || parts[2] !== "doc" || parts.length !== 3) {
		return false;
	}
	const { harness, context } = deps;
	try {
		const doc = await harness.snapshot(RouterDoc, context);
		// router 未接线：常驻循环未启用或 router 任务未登记 → 明确错误码，不回 200 空态
		if (doc?.enabled !== true || doc.routerTaskId === undefined) {
			json(res, 503, { error: "router loop not wired（enabled=false 或无 router 任务）；接线后可读 RouterDoc 快照" });
			return true;
		}
		// 回包 = doc 原样 JSON（设计 D3：无包装、无 snapshotAt，去 delta 化由 snapshot 完成）
		json(res, 200, doc);
		return true;
	} catch (error) {
		json(res, 500, { error: String(error) });
		return true;
	}
}
