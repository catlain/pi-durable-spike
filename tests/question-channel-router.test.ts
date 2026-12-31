/**
 * 问用户通道·router 会话 / 持久化面测试（durable-question-channel）。
 * 自 ./question-channel.test.ts 拆出（该文件触及后超 200 行线，批 T 6.19 文档同步时按线拆分），
 * 断言面编号沿用原文件：5. router 提问不阻塞周期扫描（router 会话调 ask_user 不落盘、不等待）
 * 6. 重启后 open 记录仍可读（「重启后记录仍在」，SQLite 持久）；末尾附默认 TTL 常量断言。
 * 隔离纪律同原文件：storage 一律临时目录 SQLite 或 MemoryStorage，绝不触碰 ~/.pi/durable/workbench.sqlite；
 * 夹具在 ./support/question-harness 与 ./support/faux-chat。
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closeHarness, openMemoryHarness, openSqliteHarness, removeTempDir } from "./support/faux-chat";
import {
	context,
	fauxAssistantMessage,
	fauxToolCall,
	lastToolResultText,
	questionSetup,
	waitForQuestion,
	waitForTaskStatus,
} from "./support/question-harness";
import { DEFAULT_QUESTION_TTL_MS } from "../durable-ext/question";
import { QuestionsDoc, listOpenQuestions } from "../durable-ext/question-store";
import { ensureRouterSession } from "../durable-ext/router";
import { Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

describe("问用户通道（durable-question-channel）", () => {
	it("router 会话调 ask_user 不落盘、不等待：只返回改道指引（提问只经 submit_ruling），run 结算后会话可继续接输入", async () => {
		const opened = await openMemoryHarness(questionSetup());
		try {
			// 真实 router 形态：ensureRouterSession（ownerless 顶层 + faux 模型 + background 常驻任务）
			const router = await ensureRouterSession(opened.harness, { model: { provider: "faux", modelId: "faux-1" }, context });
			expect(router.reused).toBe(false);
			const conv = await opened.harness.conversation(router.conversationId, context);
			if (!conv) throw new Error("router conversation missing");

			opened.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("ask_user", { question: "这条 backlog 派单吗？", context: "router 扫描" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("已记录问题。"),
				fauxAssistantMessage("下一轮扫描完成。"),
			]);
			// 第一轮：立即返回（不 park）；若工具 park，submission.wait 不会 settle（会话一直忙）→ 本行超时红
			const first = await conv.submit({ type: "input", content: "扫一轮" }, context);
			const firstSettled = await first.wait(context);
			expect(firstSettled.status).toBe("done");

			// 批 S 修订（run5 实证同一问题落两条、工具问出的那条答复无人消费）：router 会话调工具不落盘——
			// 问题 doc 无记录；工具结果是指向 submit_ruling 的改道指引（批 T：裁决载体改提交工具，design D17）
			const doc = await opened.harness.snapshot(QuestionsDoc, context);
			expect(Object.keys(doc?.questions ?? {})).toHaveLength(0);
			const toolText = await lastToolResultText(opened.harness, router.conversationId);
			expect(toolText).toContain("未落盘");
			expect(toolText).toContain("submit_ruling");
			expect(toolText).toContain("decision: ask_user");

			// 第二轮提交照常结算：router 会话空闲、周期不被阻塞（无 followUp 堆积）
			const second = await conv.submit({ type: "input", content: "再扫一轮" }, context);
			const secondSettled = await second.wait(context);
			expect(secondSettled.status).toBe("done");
		} finally {
			await closeHarness(opened.harness);
		}
	}, 15000);

	it("重启后 open 记录仍可读：SQLite 同 storage 重开，问题 doc 未答记录仍可经列表读取", async () => {
		const opened = await openSqliteHarness(questionSetup());
		let firstClosed = false;
		try {
			opened.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("ask_user", { question: "重启后还在吗？", context: "持久性" }), {
					stopReason: "toolUse",
				}),
			]);
			void (await opened.root.submit({ type: "input", content: "问用户" }, context));
			const record = await waitForQuestion(opened.harness);
			await waitForTaskStatus(opened.harness, record.taskId, "sleeping");

			// 进程关闭（不删临时目录）
			await opened.harness.close(context);
			firstClosed = true;

			// 以同一 SQLite storage 重开（registry 重装同款扩展）
			const setup2 = questionSetup();
			const harness2 = await Harness.open(
				await openNodeSqliteStorage(join(opened.directory!, "session.sqlite")),
				{ models: setup2.models, registry: setup2.registry },
				context,
			);
			try {
				// 未答记录仍可读（durable 持久）
				const doc = await harness2.snapshot(QuestionsDoc, context);
				const persisted = doc?.questions[record.id];
				expect(persisted?.status).toBe("open");
				expect(persisted?.question).toBe("重启后还在吗？");
				// 等待方任务 sleeping 仍 live → 待答列表仍返回它，可继续展示与答复
				const visible = await listOpenQuestions(harness2, context);
				expect(visible.map((q) => q.id)).toContain(record.id);
			} finally {
				await harness2.close(context);
			}
		} finally {
			if (!firstClosed) await opened.harness.close(context).catch(() => {});
			await removeTempDir(opened.directory!);
		}
	}, 15000);

	it("默认 until 常量为 24h（DEFAULT_QUESTION_TTL_MS，可配置覆盖）", () => {
		expect(DEFAULT_QUESTION_TTL_MS).toBe(24 * 60 * 60 * 1000);
	});
});
