/**
 * 问用户通道测试夹具（tests/question-channel.test.ts 专用辅助）。
 * 从 spike-basics 的通用夹具（./faux-chat）上叠加：装好问用户通道扩展的 setup、
 * 临时端口 HTTP server、问题记录/任务状态等待器、工具结果文本读取。
 * 隔离纪律：storage 一律临时目录 SQLite 或 MemoryStorage；HTTP 监听一律 listen(0)。
 */
import { AddressInfo } from "node:net";
import { createServer } from "node:http";
import type { Context } from "@earendil-works/chord/context";
import { ToolResultEntry, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { chatSetup, fauxAssistantMessage, fauxToolCall, textOf, waitFor } from "./faux-chat";
import { createQuestionExtension } from "../../durable-ext/question";
import { QuestionsDoc, type QuestionRecord } from "../../durable-ext/question-store";
import { handleQuestionRequest } from "../../durable-ext/question-http";
import { RouterExtension } from "../../durable-ext/router";

export const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;
export const context = BACKGROUND_CONTEXT;
import { BACKGROUND_CONTEXT } from "./faux-chat";

/** 装好问用户通道扩展（+ RouterExtension 供 router 会话判定/常驻任务）的 setup。 */
export function questionSetup(ttlMs?: number) {
	const setup = chatSetup();
	setup.registry.install(RouterExtension);
	setup.registry.install(createQuestionExtension(ttlMs === undefined ? {} : { ttlMs }));
	return setup;
}

export { fauxAssistantMessage, fauxToolCall };

/** 临时端口 HTTP server，直跑 handleQuestionRequest（now 缺省宿主时钟；手动钟的测试传入自己的时钟）。返回 base URL 与关闭函数。 */
export async function startQuestionServer(harness: Harness, now?: () => number) {
	const server = createServer((req, res) => {
		void handleQuestionRequest(req, res, { harness, context, ...(now === undefined ? {} : { now }) });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		close: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

/** 等待 doc 里出现第一条 open 问题记录并返回它。 */
export async function waitForQuestion(harness: Harness): Promise<QuestionRecord> {
	let record: QuestionRecord | undefined;
	await waitFor(async () => {
		const doc = await harness.snapshot(QuestionsDoc, context);
		const open = Object.values(doc?.questions ?? {});
		record = open[0];
		return record !== undefined;
	});
	return record!;
}

/** 等待任务进入指定状态。 */
export async function waitForTaskStatus(harness: Harness, taskId: TaskId, status: string) {
	await waitFor(async () => {
		const task = await harness.getTask(taskId, context);
		return task?.state.status === status;
	});
}

/** transcript 里最后一个工具结果的文本（ToolResultEntry 形态，官方例 43 同款读取）。 */
export async function lastToolResultText(harness: Harness, conversationId: number): Promise<string> {
	const conv = await harness.conversation(conversationId as never, context);
	if (!conv) throw new Error("conversation missing");
	const page = await conv.entries({}, 1000, undefined, context);
	const entry = [...page.items].reverse().find((item) => ToolResultEntry.is(item));
	const message = entry?.model?.[0];
	return textOf(message as { role: string; content: unknown } | undefined) ?? "";
}
