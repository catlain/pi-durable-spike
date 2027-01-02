// autoMerge 开关 HTTP 端点（change durable-pr-review-gate 任务 5.1，design D6；实现放本独立模块——
// workbench.ts 已超 shepherd 200 行阈值，只留一行路由分发，照 handlePrCheckRequest 的接线形态）。
// POST /api/router/auto-merge { enabled }：写 RouterDoc 顶层 autoMerge（经 durable commit，并发竞态受
// commit 串行化保护）。开关缺省开，消费点读 `doc?.autoMerge !== false`（键缺失 = 开）；写入即整值覆写，
// 缺省口径不受写入路径影响。监督回路（design D6 / U4「抽查 → 错合 → 关开关止损」）要求任何 live 时刻
// 都能关：router running / sleeping 期间照常可写（不设 sleeping 门槛——pr-check 的 409 是投递特有的
//「接不上本轮入睡键」问题，本端点只写 doc 不投信号，无此约束）；任务已非 live（terminal / completing /
// abortRequested，isWaiterGone 单源判据）→ 409——运行态开关已无作用对象，不静默成功。
// 校验链（先例 question-http.ts 输入校验在前 + router-pr-http.ts 接线档位）：非法 body 400（workbench
// body() 同款 UTF-8 fatal 解码纪律，非法字节 fail-loud 不存乱码；enabled 必须 boolean）→ router 未接线
// 503 → 任务不存在 404 → 非 live 409 → commit 写 doc → 200 回显现值。
// 测试经临时端口 listen(0) 直跑本处理器（先例 startPrCheckServer / startQuestionServer）。
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { isWaiterGone } from "./question-store.ts";
import { RouterDoc } from "./router-doc.ts";

export type AutoMergeHttpDeps = {
	readonly harness: Harness;
	readonly context: Context;
};

const json = (res: import("node:http").ServerResponse, status: number, payload: unknown): void => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
};

// workbench body() 同款纪律：TextDecoder(fatal: true) 非法 UTF-8（如 Windows GBK 控制台 curl 的字节）抛错 → 400
const decoder = new TextDecoder("utf-8", { fatal: true });

/** 读取请求体的 enabled 字段（原样返回，boolean 校验交调用方——非法形态回 400 而非静默丢弃）。 */
async function readEnabled(req: import("node:http").IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const payload = JSON.parse(decoder.decode(Buffer.concat(chunks))) as Record<string, unknown>;
	return payload.enabled;
}

/**
 * autoMerge 开关路由（任务 5.1）。命中 POST /api/router/auto-merge 时写响应并返回 true（调用方不再处理）；
 * 未命中返回 false。处理器自带错误兜底（400 / 500），不向调用方抛出。
 */
export async function handleAutoMergeRequest(
	req: import("node:http").IncomingMessage,
	res: import("node:http").ServerResponse,
	deps: AutoMergeHttpDeps,
): Promise<boolean> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const parts = url.pathname.split("/").filter(Boolean);
	if (req.method !== "POST" || parts[0] !== "api" || parts[1] !== "router" || parts[2] !== "auto-merge" || parts.length !== 3) {
		return false;
	}
	const { harness, context } = deps;
	try {
		// 输入校验在前（question-http.ts 先例）：非法 body / enabled 非 boolean → 400，不触资源状态
		let enabled: unknown;
		try {
			enabled = await readEnabled(req);
		} catch {
			json(res, 400, { error: "request body is not valid UTF-8 JSON" });
			return true;
		}
		if (typeof enabled !== "boolean") {
			json(res, 400, { error: "enabled must be a boolean" });
			return true;
		}
		// router 未接线：常驻循环未启用或 router 任务未登记 → 明确错误码（先例 router-pr-http.ts）
		const doc = await harness.snapshot(RouterDoc, context);
		if (doc?.enabled !== true || doc.routerTaskId === undefined) {
			json(res, 503, { error: "router loop not wired（enabled=false 或无 router 任务）；开关无作用对象" });
			return true;
		}
		// 任务不存在：routerTaskId 指向的任务查无 → 404（任务原文点名档）
		const task = await harness.getTask(doc.routerTaskId, context);
		if (task === undefined) {
			json(res, 404, { error: "router task not found" });
			return true;
		}
		// 非 live（terminal / completing / abortRequested）→ 409：不静默成功；live（running / sleeping）期间照常可写
		if (isWaiterGone(task)) {
			json(res, 409, { error: `router task is not live（${task.state.status}）；开关无作用对象` });
			return true;
		}
		const value: boolean = enabled;
		await harness.commit(async (tx) => {
			(await tx.doc(RouterDoc)).autoMerge = value;
		}, context);
		json(res, 200, { status: "ok", autoMerge: value });
		return true;
	} catch (error) {
		json(res, 500, { error: String(error) });
		return true;
	}
}
