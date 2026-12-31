// router dispatch / gate 测试夹具（change durable-router-owner-worker 批 F；任务 3.10 修订：定时复核 watch →
// 阶段请示 gate，owner 回报经 GateRequest 信号提前唤醒 router）。
// 形态对齐 .pi-tmp/smoke-router-loop.ts（批 E 冒烟）：手动钟 + MemoryStorage + faux 路由 +
// ensureRouterSession({ autoStart: true })；storage 引用暴露给测试，供 submissionByRequest 验证 requestId 契约。
// 时序纪律（design D13 ④）：提前唤醒的轮转不走扫描、回睡原定时刻，轮次号照常 +1——多轮断言用
// runRoundsUntil（条件驱动）；要「回报落在 router 已睡着」的确定时点用两步回报法（owner-harness.ts）。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText, fauxToolCall, type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	Harness,
	MemoryStorage,
	type ConversationId,
	type TaskId,
} from "@earendil-works/pi-durable";
import { ensureRouterSession } from "../../durable-ext/router";
import { RouterDoc, type DispatchRecord } from "../../durable-ext/router-doc";
import type { ScanSubmissionRecord } from "../../durable-ext/scan-contract";
import { waitFor, textOf } from "./faux-chat";
import { harnessRegistry, type HarnessRegistry } from "./harness-registry";

export const context = BACKGROUND_CONTEXT;
export const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

let clock = Date.UTC(2026, 11, 30, 8);
export const nowClock = () => clock;
export const advanceClock = (to: number) => {
	clock = to;
};

export type RouterOpened = {
	readonly faux: ReturnType<typeof fauxProvider>;
	readonly harness: Harness;
	readonly storage: MemoryStorage;
	/** 品牌类型：ensureRouterSession 返回的 ConversationId / TaskId（Id = number & brand）。 */
	readonly conversationId: ConversationId;
	readonly taskId: TaskId;
};

/** 打开带 router 常驻循环的 MemoryStorage harness（手动钟、resume；autoStart 缺省 true，批 G 加参数供骨架分支用例；
 * cwd 缺省 = DEFAULT_ROUTER_CWD（真实簇根，只读扫描；批 O 加参数供需要自带 .pi/backlog/ 夹具的用例隔离）；
 * registry 可注入——入口装配回归用例传 workbench.ts 的同一装配；scanSubmission = resume 前写入 doc.scanSubmission（6.18，design D17；round 由写入方定；缺省不写 = 无提交不派单）。 */
export async function openRouterHarness(
	options: {
		readonly autoStart?: boolean;
		readonly cwd?: string;
		readonly registry?: HarnessRegistry;
		readonly scanSubmission?: ScanSubmissionRecord;
	} = {},
): Promise<RouterOpened> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = options.registry ?? harnessRegistry();
	const storage = new MemoryStorage();
	const harness = await Harness.open(storage, { models, registry, now: () => clock }, context);
	const session = await ensureRouterSession(harness, {
		model: FAUX_MODEL,
		context,
		autoStart: options.autoStart ?? true,
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
	});
	if (options.scanSubmission !== undefined) {
		// 结论不经回答文本：resume 前以「已提交」形态注入（design D17）；全链路工具路径见 router-submit.test.ts
		await harness.commit(async (tx) => ((await tx.doc(RouterDoc)).scanSubmission = options.scanSubmission), context);
	}
	harness.resume();
	return { faux, harness, storage, conversationId: session.conversationId, taskId: session.taskId };
}

// 裁决提交夹具在 ruling-fixtures.ts（批 T 6.20 重写为 submit_ruling 工具参数形态）；re-export 保持既有
// import 路径（import 供 routerRoute 默认参数，re-export 供既有测试）。
import { rulingApprove, type RulingToolArgs } from "./ruling-fixtures";
export {
	rulingApprove,
	rulingReject,
	rulingAskUser,
	rulingAskUserNoQuestion,
	RULING_MALFORMED,
	doneApproveWithCommit,
	DONE_APPROVE_NO_COMMIT,
	writeRuling,
} from "./ruling-fixtures";

/**
 * faux 路由：按最后一条非 system 消息文本分流——扫描输入回四分类 JSON、阶段请示输入回裁决（对象 =
 * submit_ruling 工具调用 / 字符串 = 纯文本不提交，见 ruling-fixtures.ts）、其余回确认文本。请示分流标记用
 * 「向你请示」（gate-input.ts 首行独有）：gate 输入含「（第 N 轮派单）」、投 owner 的裁决输入含「阶段请示」，
 * 拿它们做标记会串台。
 */
export function routerRoute(classification: string, ruling: RulingToolArgs | string = rulingApprove()): FauxResponseStep {
	return (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("轮扫描")) return fauxAssistantMessage(classification);
		// 阶段命令（批 R2 任务 6.11）与通用裁决输入都回裁决：对象 = submit_ruling 工具调用；字符串 = 纯文本不提交
		if (text?.includes("向你请示") || text?.includes("【阶段命令")) {
			if (typeof ruling === "string") return fauxAssistantMessage(ruling);
			return fauxAssistantMessage([fauxToolCall("submit_ruling", ruling as never)], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage("收到。");
	};
}

/** 队列化 route：填 N 个相同路由应答（22 例 setResponses 形态）。 */
export function armRoute(opened: RouterOpened, route: FauxResponseStep, count = 60): void {
	opened.faux.setResponses(Array.from({ length: count }, () => route));
}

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
		const task = await harness.getTask(taskId, context);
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
	const task = await harness.getTask(taskId, context);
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

/** 派单（第一轮）后拿到 file 对应的分派记录（router 会话只跑一轮扫描，owner 首响由路由决定）。 */
export async function dispatchOnce(opened: RouterOpened, classification: string, file = "c.md"): Promise<DispatchRecord | undefined> {
	armRoute(opened, routerRoute(classification));
	await awaitSleepingRound(opened.harness, opened.taskId, 2);
	const doc = await opened.harness.snapshot(RouterDoc, context);
	return doc?.dispatches[file];
}

/** 读取 file 当前的分派记录（条件断言用：runRoundsUntil 的 predicate 常态）。 */
export async function dispatchOf(opened: RouterOpened, file: string): Promise<DispatchRecord | undefined> {
	return (await opened.harness.snapshot(RouterDoc, context))?.dispatches[file];
}

export { fauxText };
