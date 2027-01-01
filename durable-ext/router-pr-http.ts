// PR 对账提前唤醒的 HTTP 端点（change durable-router-pr-gate 批 E §4.4，design D7；实现放本独立模块——
// workbench.ts 已到 shepherd 200 行阈值，只留一行路由分发，照 handleQuestionRequest 的接线形态）。
// POST /api/pr-check：审查会话在 GitHub 合并 PR 后 `curl -X POST ${WORKBENCH_HTTP_ORIGIN}/api/pr-check`（端点
// 单源 paths.ts WORKBENCH_HTTP_ORIGIN，批 K 任务 10.2 ③）——
// 投 `harness.signal(routerTaskId, PrCheck, prCheckKey(doc.round), { note }, ctx)` 提前唤醒 sleeping 的
// router 常驻任务，按 SignalResult 五分支回显（delivered / duplicate 幂等 / closed / invalid / not_found，
// 形态同 question-http.ts 先例）。前置校验（先验 doc 再 signal，不静默成功）：
// - router 未接线（enabled !== true 或 routerTaskId 缺失）→ 503 明确错误码；
// - router 任务不在 sleeping（running / 未启动 / 已终态）→ 409 明确错误码——running 期间投递会被 memo
//   吞掉、本轮入睡换新代数键（wakeKey）接不上；拒绝投递，下一轮 gate 相位对账兜底（design D7 低频轮询）。
// PrCheck 键的代数按 doc.round 现值取（投递方口径，同 Answer 键——Design Note §5「唤醒信号键」）。
// 测试经临时端口 listen(0) 直跑本处理器（参考 question-http.test.ts 起法）；五分支回显用
// vi.spyOn(harness, "signal") 稳定构造（question-channel.test.ts:110 先例）。
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { PrCheck, prCheckKey, RouterDoc } from "./router-doc.ts";

export type PrCheckHttpDeps = {
	readonly harness: Harness;
	readonly context: Context;
};

const json = (res: import("node:http").ServerResponse, status: number, payload: unknown): void => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
};

/**
 * PrCheck 负载读取（note 可选备注；负载只是备注，解析失败不阻断唤醒）。无负载口径（tasks 11.1）：
 * 空 body / 非法 JSON / 合法 JSON 但无 note 键（payload.note === undefined，如 {} body）→ {}。
 * 非 string 的 note（数字 / null 等）原样透传给 schema 校验（invalid 分支可经端点触达，fail-loud 不静默丢弃）。
 */
async function readNote(req: import("node:http").IncomingMessage): Promise<{ note?: string }> {
	try {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		if (chunks.length === 0) return {};
		const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
		if (payload.note === undefined) return {};
		if (typeof payload.note === "string") return { note: payload.note };
		return { note: payload.note } as { note?: string };
	} catch {
		return {};
	}
}

/**
 * PR 对账提前唤醒路由（4.4）。命中 POST /api/pr-check 时写响应并返回 true（调用方不再处理）；
 * 未命中返回 false。处理器自带错误兜底（500 内部错误），不向调用方抛出。
 */
export async function handlePrCheckRequest(
	req: import("node:http").IncomingMessage,
	res: import("node:http").ServerResponse,
	deps: PrCheckHttpDeps,
): Promise<boolean> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const parts = url.pathname.split("/").filter(Boolean);
	if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "pr-check" || parts.length !== 2) return false;
	const { harness, context } = deps;
	try {
		const doc = await harness.snapshot(RouterDoc, context);
		// router 未接线：常驻循环未启用或 router 任务未登记 → 明确错误码，不投递
		if (doc?.enabled !== true || doc.routerTaskId === undefined) {
			json(res, 503, { error: "router loop not wired（enabled=false 或无 router 任务）；接线后由 gate 相位对账 PR 状态" });
			return true;
		}
		// router 未入睡：running / terminal 期间投递接不上本轮入睡的键 → 明确错误码（409 / 404），不投递
		const task = await harness.getTask(doc.routerTaskId, context);
		if (task === undefined) {
			json(res, 404, { error: "router task not found" });
			return true;
		}
		if (task.state.status !== "sleeping") {
			json(res, 409, {
				error: `router task is ${task.state.status}, not sleeping；下一轮 gate 相位会照常对账 PR 状态（低频轮询兜底）`,
			});
			return true;
		}
		const payload = await readNote(req);
		const result = await harness.signal(doc.routerTaskId, PrCheck, prCheckKey(doc.round), payload, context);
		switch (result) {
			case "delivered":
				json(res, 200, { status: "ok", result: "delivered" });
				return true;
			case "duplicate":
				// 幂等：值已在等待方 memo（同键重复投递），返回成功
				json(res, 200, { status: "ok", result: "duplicate" });
				return true;
			case "closed":
				json(res, 409, { error: "router task ended or the wait slot expired；对账回退到周期轮转兜底" });
				return true;
			case "invalid":
				json(res, 400, { error: "signal payload invalid for the waiting task" });
				return true;
			case "not_found":
				json(res, 404, { error: "router task not found" });
				return true;
		}
	} catch (error) {
		json(res, 500, { error: String(error) });
		return true;
	}
}
