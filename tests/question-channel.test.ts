/**
 * 问用户通道测试（change durable-router-owner-worker §2a：任务 2.5，依赖 1.4 测试基建）。
 * 断言面对齐 specs/durable-question-channel/spec.md 全部 Requirement / Scenario：
 * 1. 提问→答复→唤醒返回（「提问后进入睡眠」「答复到达后工具醒来返回」「提问写入问题记录」）
 * 2. 超时 expired（「到期标记 expired」，wake.reason === "expired" 判定）
 * 3. 对已 expired / void / 已过期 open 问题答复被拒（409、不调 harness.signal）
 * 4. 等待方任务终止后记录转 void（「等待方任务已终止的记录转 void」「查询待答问题」对账）
 * 5. router 提问不阻塞周期（「router 提问不阻塞周期扫描」）→ 见 ./question-channel-router.test.ts（200 行线拆分）
 * 6. 重启后 open 记录仍可读（「重启后记录仍在」，SQLite 持久）→ 同上
 * 隔离纪律：storage 一律临时目录 SQLite 或 MemoryStorage，绝不触碰 ~/.pi/durable/workbench.sqlite；
 * HTTP 监听一律临时端口 listen(0)。夹具在 ./support/question-harness。
 */
import { describe, expect, it, vi } from "vitest";
import { closeHarness, openMemoryHarness, openSqliteHarness } from "./support/faux-chat";
import {
	context,
	fauxAssistantMessage,
	fauxToolCall,
	lastToolResultText,
	questionSetup,
	startQuestionServer,
	waitForQuestion,
	waitForTaskStatus,
} from "./support/question-harness";
import { Answer } from "../durable-ext/question";
import { QuestionsDoc } from "../durable-ext/question-store";
import type { TaskId } from "@earendil-works/pi-durable";

describe("问用户通道（durable-question-channel）", () => {
	it("提问→答复→唤醒返回：工具 sleep 后 signal 投递，醒来返回答复文本，记录转 answered", async () => {
		const opened = await openSqliteHarness(questionSetup());
		try {
			opened.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("ask_user", { question: "部署窗口选哪个？", context: "发布计划" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("用户已答复。"),
			]);
			const submission = await opened.root.submit({ type: "input", content: "问用户" }, context);

			// 提问写入问题记录（open、含文案/上下文/taskId/key/until）
			const record = await waitForQuestion(opened.harness);
			expect(record.status).toBe("open");
			expect(record.question).toBe("部署窗口选哪个？");
			expect(record.context).toBe("发布计划");
			expect(record.taskId).toBeDefined();
			expect(record.key).toBe("1");
			expect(record.until).toBeGreaterThan(record.askedAt);

			// 工具级睡眠：任务 sleeping
			await waitForTaskStatus(opened.harness, record.taskId, "sleeping");

			// 用户经端点同款路径答复：harness.signal 投递 → delivered
			const result = await opened.harness.signal(record.taskId, Answer, record.key, { answer: "周五 17 点" }, context);
			expect(result).toBe("delivered");

			// 工具醒来返回答复文本，run 正常结算
			const settled = await submission.wait(context);
			expect(settled.status).toBe("done");
			const toolText = await lastToolResultText(opened.harness, opened.root.id);
			expect(toolText).toContain("周五 17 点");

			// 记录转 answered（答复与时间落盘）
			const doc = await opened.harness.snapshot(QuestionsDoc, context);
			const answered = doc?.questions[record.id];
			expect(answered?.status).toBe("answered");
			expect(answered?.answer).toBe("周五 17 点");
			expect(answered?.answeredAt).toBeDefined();
		} finally {
			await closeHarness(opened.harness, opened.directory);
		}
	}, 15000);

	it("超时 expired：until 到期无答复，工具以 wake.reason === 'expired' 醒来返回超时标记，记录置 expired", async () => {
		const opened = await openMemoryHarness(questionSetup(300));
		try {
			opened.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("ask_user", { question: "急问：要不要回滚？", context: "线上告警" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("收到超时。"),
			]);
			const submission = await opened.root.submit({ type: "input", content: "问用户" }, context);
			const record = await waitForQuestion(opened.harness);
			expect(record.until).toBeLessThan(Date.now() + 10_000); // ttlMs=300 已生效（非 24h 默认）
			await waitForTaskStatus(opened.harness, record.taskId, "sleeping");

			// 不投递答复：默认 timer 在 until 到点以 expired 唤醒（无 onWake，D2 默认时钟路径）
			const settled = await submission.wait(context);
			expect(settled.status).toBe("done");

			// 工具走了 wake.reason === "expired" 分支：返回超时标记、记录置 expired
			const toolText = await lastToolResultText(opened.harness, opened.root.id);
			expect(toolText).toContain("超时");
			const doc = await opened.harness.snapshot(QuestionsDoc, context);
			expect(doc?.questions[record.id]?.status).toBe("expired");
		} finally {
			await closeHarness(opened.harness);
		}
	}, 15000);

	it("对已 expired / void / 已过期 open 问题答复被拒：409、不调 harness.signal；过期 open 顺手置 expired", async () => {
		const opened = await openMemoryHarness(questionSetup());
		try {
			// 直接构造三种 doc 状态（taskId 为不存在的占位任务——断言点恰是 signal 不被调用）
			const far = Date.now() + 3_600_000;
			const past = Date.now() - 1_000;
			await opened.harness.commit(async (tx) => {
				const doc = await tx.doc(QuestionsDoc);
				doc.questions["t:1"] = { id: "t:1", taskId: 101 as unknown as TaskId, key: "1", question: "q1", context: "c", askedAt: past, until: far, status: "expired" };
				doc.questions["t:2"] = { id: "t:2", taskId: 102 as unknown as TaskId, key: "2", question: "q2", context: "c", askedAt: past, until: far, status: "void" };
				doc.questions["t:3"] = { id: "t:3", taskId: 103 as unknown as TaskId, key: "3", question: "q3", context: "c", askedAt: past - 1_000, until: past, status: "open" };
			}, context);
			const signalSpy = vi.spyOn(opened.harness, "signal");
			const server = await startQuestionServer(opened.harness);
			try {
				for (const id of ["t:1", "t:2"]) {
					const res = await fetch(`${server.base}/api/questions/${id}/answer`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ answer: "迟到的答复" }),
					});
					expect(res.status).toBe(409);
				}
				// open 但已过 until：直接 409 不调 signal，且顺手置 expired
				const res3 = await fetch(`${server.base}/api/questions/t:3/answer`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ answer: "压线答复" }),
				});
				expect(res3.status).toBe(409);
				const doc = await opened.harness.snapshot(QuestionsDoc, context);
				expect(doc?.questions["t:3"]?.status).toBe("expired");
				expect(signalSpy).not.toHaveBeenCalled();
			} finally {
				await server.close();
			}
		} finally {
			await closeHarness(opened.harness);
		}
	});

	it("等待方任务终止后记录转 void：GET /api/questions 对账把 open 记录写 void 并移出待答列表", async () => {
		const opened = await openSqliteHarness(questionSetup());
		try {
			opened.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("ask_user", { question: "这个口径对吗？", context: "报表口径" }), {
					stopReason: "toolUse",
				}),
			]);
			void (await opened.root.submit({ type: "input", content: "问用户" }, context));
			const record = await waitForQuestion(opened.harness);
			await waitForTaskStatus(opened.harness, record.taskId, "sleeping");

			const server = await startQuestionServer(opened.harness);
			try {
				// 对账前：open 记录在待答列表（场景「查询待答问题」正例）
				const before = await fetch(`${server.base}/api/questions`);
				expect(before.status).toBe(200);
				const beforeBody = (await before.json()) as { questions: { id: string }[] };
				expect(beforeBody.questions.map((q) => q.id)).toContain(record.id);

				// 等待方终止（用户经会话「停止」中断等待方 → 任务 terminal）
				await opened.harness.abortTask(record.taskId, context);
				await waitForTaskStatus(opened.harness, record.taskId, "terminal");

				// 对账：写 void 并移出待答列表；对它的答复返回错误码、不调 signal
				const signalSpy = vi.spyOn(opened.harness, "signal");
				const after = await fetch(`${server.base}/api/questions`);
				const afterBody = (await after.json()) as { questions: { id: string }[] };
				expect(afterBody.questions.map((q) => q.id)).not.toContain(record.id);
				const doc = await opened.harness.snapshot(QuestionsDoc, context);
				expect(doc?.questions[record.id]?.status).toBe("void");
				const answer = await fetch(`${server.base}/api/questions/${record.id}/answer`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ answer: "答复" }),
				});
				expect(answer.status).toBe(409);
				expect(signalSpy).not.toHaveBeenCalled();
			} finally {
				await server.close();
			}
		} finally {
			await closeHarness(opened.harness, opened.directory);
		}
	}, 15000);
});
