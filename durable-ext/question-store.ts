// 问题记录读写与状态迁移（change durable-router-owner-worker §2a：任务 2.1）。
// 设计依据 design.md D4 + review Round 1 M1/M2 处置：
// - Durable 只存 signal key 与 deadline、不存问题文案，问题文案 / 上下文 / 状态由宿主
//   session 级 doc（workbench.questions）持久化；
// - 等待方已终止的 open 记录写 void（terminal / completing / abortRequested 或不存在）。
// 使用方：ask_user 工具（question.ts）、HTTP 端点（question-http.ts）。
import type { Context } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import { defineDoc, defineSignal, type TaskId, type ToolExecutionApi } from "@earendil-works/pi-durable";

/**
 * 答复信号：用户经 HTTP 端点答复时 harness.signal 投递（§2a 任务 2.3），等待方醒来以 readSignal 读值。
 * §3a 从 question.ts 挪入本模块：router 常驻任务的 sleeping signals 需要 Answer.key（任务 3.1），
 * 而 question.ts import RouterDoc（router.ts）——放此处避免 router.ts → question.ts → router.ts 循环导入。
 * question.ts re-export 本定义，既有引用路径不变。
 */
export const Answer = defineSignal({ name: "workbench.answer", version: 1, schema: obj({ answer: str() }) });

/** 问题默认等待期限：24h（design D4 / review m4 处置）。§3b-2 从 question.ts 挪入：
 * router 侧模块（router-gate / router-relay）落盘问题也要用同一常量，而 question.ts
 * import RouterDoc（router.ts）——放此处避免 router-gate → question.ts → router.ts →
 * router-loop.ts → router-gate.ts 循环导入。question.ts re-export 本定义，既有引用路径不变。 */
export const DEFAULT_QUESTION_TTL_MS = 24 * 60 * 60 * 1000;

export type QuestionStatus = "open" | "answered" | "expired" | "void";

/**
 * 一条问题的宿主记录（spec durable-question-channel「问题记录持久化在宿主 doc」）。
 * status：open 待答 / answered 已答 / expired 超过 until 未答 / void 等待方已终止
 * （等待方任务 terminal / completing / abortRequested 或不存在）。
 */
export type QuestionRecord = {
	/** 问题 id；幂等键 = taskId + key（design D4「问题 id 幂等（taskId+key）」）。 */
	id: string;
	/** 等待方 durable 任务（工具调用自身的工具任务）。 */
	taskId: TaskId;
	/** 答复信号 key（Answer.key(key)）。 */
	key: string;
	/** 问题文案。 */
	question: string;
	/** 上下文说明。 */
	context: string;
	/** 提出时间（宿主时钟 ms）。 */
	askedAt: number;
	/** 期限时间戳（默认 askedAt + DEFAULT_QUESTION_TTL_MS）。 */
	until: number;
	status: QuestionStatus;
	/** 以下仅 status === "answered" 有值。 */
	answer?: string;
	answeredAt?: number;
};

/** 问题记录 doc：session 级单例，HTTP 端点全局查询（§2.1 / §2.3）。 */
export const QuestionsDoc = defineDoc<{ questions: Record<string, QuestionRecord> }>({
	kind: "workbench.questions",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ questions: {} }),
});

/** 问题 id 由 taskId + key 组成。 */
export function questionId(taskId: TaskId, key: string): string {
	return `${taskId}:${key}`;
}

/**
 * 问题记录读写面：ToolExecutionApi（ask_user 工具内）与 Harness（HTTP 端点内）都满足的
 * 结构化子集 —— commit / snapshot 签名一致（harness/types.d.ts ToolExecutionApi vs Harness）。
 */
export type QuestionStore = Pick<ToolExecutionApi, "commit" | "snapshot">;

/** 等待方任务的最小观测面（Harness.getTask 返回 TaskRecord 的相关字段）。 */
export type WaiterTask = {
	readonly state: { readonly status: string };
	readonly abortRequested: boolean;
};

/** 等待方是否已终止（design D4 / review M2：不存在 / terminal / completing / abortRequested）。 */
export function isWaiterGone(task: WaiterTask | undefined): boolean {
	return (
		task === undefined ||
		task.state.status === "terminal" ||
		task.state.status === "completing" ||
		task.abortRequested
	);
}

/** 待答列表对账面：QuestionStore 加 getTask（harness.snapshot(RouterDoc) 的 router.ts 同构）。 */
export type QuestionLedger = QuestionStore & {
	getTask(id: TaskId, context: Context): Promise<WaiterTask | undefined>;
};

/** 按 id 读单条记录（快照读，无写入）。 */
export async function getQuestion(store: QuestionStore, id: string, context: Context): Promise<QuestionRecord | undefined> {
	const doc = await store.snapshot(QuestionsDoc, context);
	return doc?.questions[id];
}

/**
 * 幂等写入问题记录（任务 2.1「按 taskId+key 幂等」；spec「重放不重复落问题记录」）：
 * 同一任务已有同文案的 open 记录时复用之（replay 安全——重放用相同 arguments 重跑）；
 * 否则分配新 key（doc 内递增序号）并写入。返回 { id, key, until }。
 */
export async function ensureQuestionRecord(
	store: QuestionStore,
	taskId: TaskId,
	args: { readonly question: string; readonly context: string },
	ttlMs: number,
	context: Context,
): Promise<{ id: string; key: string; until: number }> {
	return store.commit(async (tx) => {
		const doc = await tx.doc(QuestionsDoc);
		for (const record of Object.values(doc.questions)) {
			if (record.taskId === taskId && record.status === "open" && record.question === args.question) {
				return { id: record.id, key: record.key, until: record.until };
			}
		}
		const key = String(Object.keys(doc.questions).length + 1);
		const id = questionId(taskId, key);
		const askedAt = Date.now();
		const until = askedAt + ttlMs;
		doc.questions[id] = {
			id,
			taskId,
			key,
			question: args.question,
			context: args.context,
			askedAt,
			until,
			status: "open",
		};
		return { id, key, until };
	}, context);
}

/**
 * 状态迁移底座：只对 status === "open" 的记录生效（幂等；已 answered 的记录
 * SHALL NOT 被翻回，spec「迟到答复被拒」「等待方任务已终止时答复被拒」）。
 */
async function markQuestion(
	store: QuestionStore,
	id: string,
	patch: Partial<Pick<QuestionRecord, "status" | "answer" | "answeredAt">>,
	context: Context,
): Promise<void> {
	await store.commit(async (tx) => {
		const doc = await tx.doc(QuestionsDoc);
		const record = doc.questions[id];
		if (record === undefined || record.status !== "open") return;
		Object.assign(record, patch);
	}, context);
}

/** open → answered（答复到达：工具读到值或端点 delivered / duplicate）。 */
export function markAnswered(
	store: QuestionStore,
	id: string,
	data: { readonly answer: string; readonly answeredAt: number },
	context: Context,
): Promise<void> {
	return markQuestion(store, id, { status: "answered", answer: data.answer, answeredAt: data.answeredAt }, context);
}

/** open → expired（超时：等待方以 wake.reason === "expired" 醒来，或端点过期校验）。 */
export function markExpired(store: QuestionStore, id: string, context: Context): Promise<void> {
	return markQuestion(store, id, { status: "expired" }, context);
}

/** open → void（等待方已终止：任务 terminal / completing / abortRequested 或不存在）。 */
export function markVoid(store: QuestionStore, id: string, context: Context): Promise<void> {
	return markQuestion(store, id, { status: "void" }, context);
}

/**
 * 待答问题列表 + 惰性对账（任务 2.1 / spec「HTTP 答复端点与信号投递」）：
 * 返回全部 open 且等待方任务仍 live 的记录；等待方已终止的 open 记录写 void 并移出列表。
 */
export async function listOpenQuestions(harness: QuestionLedger, context: Context): Promise<QuestionRecord[]> {
	const doc = await harness.snapshot(QuestionsDoc, context);
	const open = Object.values(doc?.questions ?? {}).filter((record) => record.status === "open");
	const visible: QuestionRecord[] = [];
	for (const record of open) {
		const task = await harness.getTask(record.taskId, context);
		if (isWaiterGone(task)) {
			await markVoid(harness, record.id, context);
			continue;
		}
		visible.push({ ...record });
	}
	return visible;
}
