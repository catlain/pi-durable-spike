// sleeping phase 实现（change durable-router-owner-worker §3：任务 3.1 / 3.10；design D10 / D13）。
// 从 router-loop.ts 拆出（shepherd 200 行阈值；与 router-dispatch.ts / router-gate.ts 同构——phase 实现体
// 独立成文件，router-loop.ts 只留状态机接线）。三件事，顺序固定：
// ① 向 router 会话写 pi.reset 清上下文（design D10：每轮 run 结算后、下一轮开始前；run 进行中提交的 reset 会在
//    postTools 边界落位并把当前 run inputs 以 unanswered/reset 结算，所以放在结算后的本相位）；
// ② 组装 sleeping signals：全部 open 问题的 Answer.key（design D4 ②）+ 全部未收口分派「下一次请示」的
//    GateRequest.key（design D13 ②）。键一律带代数（router-doc.ts wakeKey）——durable 的 sleeping signals 是
//    带截止时间的等待槽位：到点唤醒时未等到值的键被标记 expired（再投递返回 closed、再列被 checkSleep 拒绝而
//    任务 fault），不能当常驻订阅跨周期复用，所以每次入睡都用「业务键 + 本次轮次」的全新键。请示序号 =
//    reportSeq + 1 确定性递增（owner-report.ts 同式），下一键必然可知——dispatched / needs_user 分派的首次
//    与再次请示都能立即唤醒；
// ③ 同一 commit 同步 doc.round / doc.nextScanAt 并提交 sleeping——until 下一周期；提前唤醒的轮转回睡到
//    max(now, nextScanAt)（design D13 ④：周期不被请示打乱，轮次编号照常 +1）。
// 已到但尚未裁决的请示 / 已答复尚未转交的问题不靠信号：入睡前复核，有则再过一遍 gate（router-loop.ts）。
import type { Context } from "@earendil-works/chord/context";
import { ResetEntry } from "@earendil-works/pi-durable";
import { Answer, QuestionsDoc } from "./question-store.ts";
import { realignRouterCwd } from "./router-cwd.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import {
	GateRequest,
	gateRequestKey,
	PrCheck,
	prCheckKey,
	ROUTER_PERIOD_MS,
	RouterDoc,
	wakeKey,
} from "./router-doc.ts";

/**
 * 每轮 reset 携带的 handoff 文本（design D10：active context 从 pi.reset 起算时给下一轮的引导）。
 * 5.1 run5 实证（router 第 2 轮扫描）：原文「从 workbench.router / workbench.questions 状态 doc …取事实」让模型照办——
 * router 会话没有读状态 doc 的工具，模型转而找到工作台 sqlite、写临时脚本直读库并翻 owner 会话（31 秒 31 次工具调用，
 * 越了「扫描只读、不主动巡视 owner」的界）。跨轮状态由程序维护、随扫描输入给到，文案须把这点说死。
 */
const ROUTER_HANDOFF =
	"进入新一轮扫描：跨轮状态（分类结论、分派台账、待答问题）由程序保存在状态 doc 并由程序维护，你没有、也不需要读取它们的工具——不要去找状态 doc 或工作台数据库文件。本轮判断只以下一条【第 N 轮扫描】输入里程序组装的事实清单为准，不要依赖旧上下文。";

/** 尚未尝试裁决的请示条数（router-loop 入睡前复核用）。 */
export async function unattemptedGateRequests(runtime: LoopRuntime, ctx: Context): Promise<number> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	return Object.values(doc?.dispatches ?? {}).filter(
		(record) =>
			record.status === "awaiting_gate" &&
			record.reportSeq !== undefined &&
			record.reportSeq !== record.gateAttemptedSeq,
	).length;
}

/**
 * sleeping phase 主体（router-loop.ts 的 sleeping handler 调用，推进 checkpoint 由调用方收尾）。
 * round = 刚结束的轮次（提交后的 checkpoint 轮次 = round + 1）；early = 本次轮转由请示 / 答复信号提前唤醒。
 */
export async function enterSleep(
	runtime: LoopRuntime,
	round: number,
	early: boolean,
	ctx: Context,
): Promise<void> {
	// ① 每轮 run 结算后清零 router 会话上下文（design D10 / spec「每轮 reset 清零上下文」）：写 pi.reset 条目
	// （head:"self"，handoff 作用户消息）——即 Conversation.reset(handoff) 的落地形态（ConversationHandle 无
	// reset 方法，官方实现同为此形态 write submission：packages/durable/src/harness/harness.ts:149-156）；
	// pi.agent 与会话 id 不变。
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const conversationId = doc?.routerConversationId;
	const handle = conversationId !== undefined ? await runtime.conversation(conversationId, ctx) : undefined;
	if (handle !== undefined && conversationId !== undefined) {
		// 入睡前校回（批 D §3.6，design D4 崩溃兑底）：阶段命令后中途崩溃遗留的检出根 cwd 在此无条件
		// 校回扫描根（幂等 configure）——保证下一轮扫描以扫描根运行
		await realignRouterCwd(runtime, conversationId, ctx);
		await handle.submit(
			{
				type: "write",
				entry: {
					kind: ResetEntry.kind,
					head: "self",
					model: [{ role: "user", content: ROUTER_HANDOFF, timestamp: runtime.now() } as const],
				},
			},
			ctx,
		);
	}
	// ② sleeping signals（design D4 ② / D13 ②）：答复与请示 signal 提前唤醒，键带本次 sleeping 的代数（文件头）
	const questions = await runtime.snapshot(QuestionsDoc, ctx);
	const gen = round + 1;
	const signals = [
		...Object.values(questions?.questions ?? {})
			.filter((question) => question.status === "open")
			.map((question) => Answer.key(wakeKey(question.key, gen))),
		...Object.entries(doc?.dispatches ?? {})
			// 预接「下一次请示」键的分派集合（design D6，change durable-router-pr-gate）：closed 已收口、
			// awaiting_merge 等 PR 合并（owner 请示写侧已被 owner-report.ts 拒收，预接只会留下到点 expired
			// 的死槽位）——都不再收 owner 请示驱动，不预接。
			.filter(([, record]) => record.status !== "closed" && record.status !== "awaiting_merge")
			.map(([file, record]) => GateRequest.key(gateRequestKey(file, (record.reportSeq ?? 0) + 1, gen))),
		// PR 对账提前唤醒键（批 E §4.3，design D7）：存在 awaiting_merge 分派时预接 PrCheck 键（POST
		// /api/pr-check 投递方按 doc.round 现值取同代数键）——审查会话合并 PR 后 curl 即提前唤醒对账；
		// 无 awaiting_merge 不预接（投递无对象，同上文不预接死槽位的理）。
		...(Object.values(doc?.dispatches ?? {}).some((record) => record.status === "awaiting_merge")
			? [PrCheck.key(prCheckKey(gen))]
			: []),
	];
	// ③ 同一 commit：doc.round / doc.nextScanAt 与 checkpoint 轮次同事务写入（design D8 的 round 计数入状态
	// doc；每轮 sleeping 时 doc.round === checkpoint.round，无双写漂移；doc.round 也是信号键的代数）。提前唤醒的
	// 轮转回睡到原定的下一轮扫描时刻（design D13 ④：不推迟也不提前扫描）；周期轮转重排下一周期。
	const now = runtime.now();
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			d.round = round + 1;
			const until =
				early && d.nextScanAt !== undefined ? Math.max(now, d.nextScanAt) : now + ROUTER_PERIOD_MS;
			d.nextScanAt = until;
			return {
				status: "sleeping",
				until,
				signals,
				checkpoint: { phase: "scan", round: round + 1 },
			};
		},
		ctx,
	);
}
