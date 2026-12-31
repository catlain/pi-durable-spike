// 问用户通道 HTTP 端点（change durable-router-owner-worker §2a：任务 2.3）。
// 设计依据 design.md D4 + spec durable-question-channel「HTTP 答复端点与信号投递」：
// - GET /api/questions：返回 open 且等待方任务仍 live 的记录（listOpenQuestions 惰性对账，
//   等待方已终止的写 void 并移出列表）；
// - POST /api/questions/:id/answer：先验 doc（status !== "open" 或 now >= until → 409 且
//   不调 harness.signal；过期且仍 open 顺手置 expired）；再投递并按 SignalResult 分支回写：
//   delivered → answered；duplicate → 幂等置 answered；closed → 按任务状态写 void / expired
//   并返回明确错误码；invalid / not_found → 明确错误码，不静默成功。
// 迟到答复的拒绝以宿主 doc 状态为准，不依赖 SignalResult（review M1：到期唤醒后 run 结束前
// deliverSignal 会返回 delivered）。
// workbench.ts 在 createServer handler 内先调 handleQuestionRequest（命中路由则已写响应）；
// 测试经临时端口 listen(0) 直跑本处理器。
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { Answer } from "./question.ts";
import { RouterDoc, wakeKey } from "./router-doc.ts";
import {
	getQuestion,
	isWaiterGone,
	listOpenQuestions,
	markAnswered,
	markExpired,
	markVoid,
} from "./question-store.ts";

export type QuestionHttpDeps = {
	readonly harness: Harness;
	readonly context: Context;
	/** 宿主时钟（缺省 Date.now；GET 过期对账与 answer 端点的 now >= until 校验用）。 */
	readonly now?: () => number;
};

const json = (res: import("node:http").ServerResponse, status: number, payload: unknown): void => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
};

async function readJsonBody(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const raw = Buffer.concat(chunks);
	if (raw.length === 0) return {};
	return JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
}

/**
 * 问用户通道路由（任务 2.3）。命中 /api/questions 路由时写响应并返回 true（调用方不再处理）；
 * 未命中返回 false。处理器自带错误兜底（400 非法 JSON / 500 内部错误），不向调用方抛出。
 */
export async function handleQuestionRequest(
	req: import("node:http").IncomingMessage,
	res: import("node:http").ServerResponse,
	deps: QuestionHttpDeps,
): Promise<boolean> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	const parts = url.pathname.split("/").filter(Boolean);
	if (parts[0] !== "api" || parts[1] !== "questions") return false;
	const { harness, context } = deps;
	try {
		// GET /api/questions → 待答列表（含惰性对账，任务 2.1）
		if (req.method === "GET" && parts.length === 2) {
			const questions = await listOpenQuestions(harness, context);
			json(res, 200, { questions });
			return true;
		}
		// POST /api/questions/:id/answer → 答复投递
		if (req.method === "POST" && parts.length === 4 && parts[3] === "answer") {
			// 路径段解码：问题 id 形如 `<taskId>:<key>`，网页端经 encodeURIComponent 提交（`:` → `%3A`），
			// WHATWG URL 的 pathname 保留百分号编码——不解码则查不到记录（网页回答全部 404）
			const id = decodeURIComponent(parts[2]!);
			let payload: Record<string, unknown>;
			try {
				payload = await readJsonBody(req);
			} catch {
				json(res, 400, { error: "request body is not valid JSON" });
				return true;
			}
			const answer = payload.answer;
			if (typeof answer !== "string") {
				json(res, 400, { error: "answer must be a string" });
				return true;
			}
			const record = await getQuestion(harness, id, context);
			if (record === undefined) {
				json(res, 404, { error: "question not found" });
				return true;
			}
			// 先验 doc：非 open 直接 409，不调 harness.signal（spec SHALL NOT 条款）
			if (record.status !== "open") {
				json(res, 409, { error: `question is ${record.status}, not open` });
				return true;
			}
			// 先验 until：已过期 → 置 expired 并 409，不调 harness.signal
			const now = deps.now?.() ?? Date.now();
			if (now >= record.until) {
				await markExpired(harness, id, context);
				json(res, 409, { error: "question expired" });
				return true;
			}
			const taskId = record.taskId;
			// 等待方 = router 常驻任务（design D4 ②）：信号键带代数（router-doc.ts wakeKey——durable 的 sleeping 信号键是
			// 带截止时间的等待槽位，router 每次入睡换新键，投递方按 doc.round 现取代数）。router 的 sleeping 窗口是
			// 下一轮扫描时刻而非问题 TTL：closed 且任务仍 live 不代表问题过期（答复照写 answered，转交由 gate 相位
			// 按 doc 状态完成，router-relay.ts reconcileQuestions）
			const router = await harness.snapshot(RouterDoc, context);
			const routerWaits = router?.routerTaskId !== undefined && router.routerTaskId === taskId;
			const signalKey = routerWaits ? wakeKey(record.key, router?.round ?? 0) : record.key;
			const result = await harness.signal(taskId, Answer, signalKey, { answer }, context);
			switch (result) {
				case "delivered":
					await markAnswered(harness, id, { answer, answeredAt: Date.now() }, context);
					json(res, 200, { id, status: "answered" });
					return true;
				case "duplicate":
					// 幂等：值已在等待方 memo，置 answered 返回成功（spec「duplicate 幂等返回已答复」）
					await markAnswered(harness, id, { answer, answeredAt: Date.now() }, context);
					json(res, 200, { id, status: "answered", duplicate: true });
					return true;
				case "closed": {
					// 按任务状态写 void / expired（design D4 / review M2）
					const task = await harness.getTask(taskId, context);
					if (isWaiterGone(task)) {
						await markVoid(harness, id, context);
						json(res, 409, { error: "waiter terminated; question void" });
						return true;
					}
					if (routerWaits) {
						await markAnswered(harness, id, { answer, answeredAt: Date.now() }, context);
						json(res, 200, { id, status: "answered", relay: "deferred" });
						return true;
					}
					await markExpired(harness, id, context);
					json(res, 409, { error: "waiter sleeping past deadline; question expired" });
					return true;
				}
				case "invalid":
					json(res, 400, { error: "signal invalid for the waiting task" });
					return true;
				case "not_found":
					json(res, 404, { error: "waiting task not found" });
					return true;
			}
		}
		json(res, 404, { error: "not found" });
		return true;
	} catch (error) {
		json(res, 500, { error: String(error) });
		return true;
	}
}
