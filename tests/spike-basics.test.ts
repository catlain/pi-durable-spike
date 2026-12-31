/**
 * 测试基建冒烟：验证 faux provider 夹具 + Harness（临时 SQLite / MemoryStorage）链路可用。
 * 写法对齐官方例 22/43（faux setResponses 脚本化应答 + submit/wait）。
 */
import { describe, expect, it } from "vitest";
import {
	allMessages,
	BACKGROUND_CONTEXT,
	closeHarness,
	fauxAssistantMessage,
	openMemoryHarness,
	openSqliteHarness,
	textOf,
} from "./support/faux-chat";

describe("pi-durable-spike 测试基建", () => {
	it("faux 模型走通一轮对话（临时目录 SQLite storage）", async () => {
		const opened = await openSqliteHarness();
		try {
			opened.faux.setResponses([fauxAssistantMessage("pong")]);
			const submission = await opened.root.submit({ type: "input", content: "ping" }, BACKGROUND_CONTEXT);
			const settled = await submission.wait(BACKGROUND_CONTEXT);
			expect(settled.status).toBe("done");
			const messages = await allMessages(opened.root);
			const answer = messages
				.filter((message) => message?.role === "assistant")
				.map((message) => textOf(message))
				.join("\n");
			expect(answer).toContain("pong");
		} finally {
			await closeHarness(opened.harness, opened.directory);
		}
	});

	it("MemoryStorage 同样走通一轮对话", async () => {
		const opened = await openMemoryHarness();
		try {
			opened.faux.setResponses([fauxAssistantMessage("memory ok")]);
			const submission = await opened.root.submit({ type: "input", content: "hello" }, BACKGROUND_CONTEXT);
			const settled = await submission.wait(BACKGROUND_CONTEXT);
			expect(settled.status).toBe("done");
			const messages = await allMessages(opened.root);
			const answer = messages
				.filter((message) => message?.role === "assistant")
				.map((message) => textOf(message))
				.join("\n");
			expect(answer).toContain("memory ok");
		} finally {
			await closeHarness(opened.harness);
		}
	});
});
