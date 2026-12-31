// subagent 工具测试（change durable-router-owner-worker 任务 6.7，design D14 ③；夹具在
// support/subagent-harness.ts，本文件只用例）。断言面对齐 specs/durable-session-hierarchy
// 「与 pi 同义的 subagent 工具」三 Scenario：同步返回 / 子会话上下文独立 / park 后崩溃重放不重跑；
// 另覆盖 frontmatter tools 白名单裁剪、timeoutMs 经 park until 超时、定义不存在不建子会话；
// 父会话 abort 边界拆至 tests/subagent-abort.test.ts（本文件 200 行阈值）。
import type { Harness, ConversationId } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, closeHarness } from "./support/faux-chat";
import { describe, expect, it } from "vitest";
import {
	PLAIN_AGENT_DEF,
	TEST_AGENT_BODY,
	TEST_AGENT_DEF,
	childRecordOf,
	context,
	listConversationIds,
	openRestartedHarness,
	openSubagentHarness,
	openSubagentHarnessSqlite,
	subagentRoute,
	transcriptText,
	writeAgentDef,
	armSubagentRoute,
} from "./support/subagent-harness";

const DISPATCH_PREFIX = "请派发";

describe("subagent 工具（durable-session-hierarchy「与 pi 同义的 subagent 工具」）", () => {
	it("按 agent 定义派子代理并同步返回：最终答复即工具结果；instructions = 定义正文；tools 白名单裁剪", async () => {
		const opened = await openSubagentHarness();
		try {
			await writeAgentDef(opened.directory, "test-writer", TEST_AGENT_DEF);
			armSubagentRoute(
				opened.faux,
				subagentRoute(
					{ name: "test-writer", task: "子代理任务：起草一段草稿。" },
					fauxAssistantMessage("草稿已完成，请查收。"),
				),
			);
			const conv = await opened.harness.conversation(opened.conversationId, context);
			await (await conv!.submit({ type: "input", content: `${DISPATCH_PREFIX} test-writer 处理任务。` }, context)).wait(context);
			const parentText = await transcriptText(opened.harness, opened.conversationId);
			expect(parentText).toContain("草稿已完成，请查收。");
			// 子会话：instructions = 定义正文（frontmatter 后 body）；tools 按 frontmatter 白名单裁剪——
			// 裁剪口径 = 父会话 offered tools ∩ 定义白名单（grep 在本夹具为父会话未 offered，不强断）
			const child = await childRecordOf(opened.harness, opened.conversationId);
			const agent = await (await opened.harness.conversation(child, context))!.agent(context);
			expect(agent.instructions).toBe(TEST_AGENT_BODY);
			const toolNames = agent.tools.map((tool) => tool.name);
			expect(toolNames).toEqual(expect.arrayContaining(["read"]));
			for (const name of toolNames) {
				expect(["read", "grep"]).toContain(name);
			}
			expect(toolNames).not.toContain("subagent");
			expect(toolNames).not.toContain("report_to_router");
		} finally {
			await opened.close();
		}
	});

	it("子会话上下文独立：任务书往返只在子 transcript；父会话只收最终答复", async () => {
		const opened = await openSubagentHarness();
		try {
			await writeAgentDef(opened.directory, "test-writer", TEST_AGENT_DEF);
			armSubagentRoute(
				opened.faux,
				subagentRoute(
					{ name: "test-writer", task: "子代理任务：独立上下文校验。" },
					fauxAssistantMessage("独立上下文内的答复。"),
				),
			);
			const conv = await opened.harness.conversation(opened.conversationId, context);
			await (await conv!.submit({ type: "input", content: `${DISPATCH_PREFIX} test-writer 处理任务。` }, context)).wait(context);
			const child = await childRecordOf(opened.harness, opened.conversationId);
			expect(child).not.toBe(opened.conversationId);
			const childText = await transcriptText(opened.harness, child);
			const parentText = await transcriptText(opened.harness, opened.conversationId);
			// 任务书与子会话内部往返只在子 transcript；父只收最终答复（工具结果）
			expect(childText).toContain("独立上下文校验");
			expect(parentText).toContain("独立上下文内的答复。");
			expect(parentText).not.toContain("请查收");
		} finally {
			await opened.close();
		}
	});

	it("frontmatter 解析：无 frontmatter 的定义用默认工具面（read/grep/find/ls）", async () => {
		const opened = await openSubagentHarness();
		try {
			await writeAgentDef(opened.directory, "plain-agent", PLAIN_AGENT_DEF);
			armSubagentRoute(
				opened.faux,
				subagentRoute(
					{ name: "plain-agent", task: "子代理任务：无 frontmatter。" },
					fauxAssistantMessage("plain-agent 答复。"),
				),
			);
			const conv = await opened.harness.conversation(opened.conversationId, context);
			await (await conv!.submit({ type: "input", content: `${DISPATCH_PREFIX} plain-agent 处理任务。` }, context)).wait(context);
			const child = await childRecordOf(opened.harness, opened.conversationId);
			const agent = await (await opened.harness.conversation(child, context))!.agent(context);
			const toolNames = agent.tools.map((tool) => tool.name);
			// 默认白名单四工具 ∩ 父 offered（夹具下 grep/find/ls 可能未 offered，断含 read 即验证默认解析）
			expect(toolNames).toContain("read");
			for (const name of toolNames) {
				expect(["read", "grep", "find", "ls"]).toContain(name);
			}
			expect(agent.instructions).toContain("plain-agent");
		} finally {
			await opened.close();
		}
	});

	it("park 后崩溃重放不重跑：同 SQLite 重开续等结算，任务书只投一次", async () => {
		const opened = await openSubagentHarnessSqlite();
		const storageFile = `${opened.directory}/session.sqlite`;
		try {
			await writeAgentDef(opened.directory, "test-writer", TEST_AGENT_DEF);
			const task = "子代理任务：崩溃重放校验。";
			armSubagentRoute(opened.faux, subagentRoute({ name: "test-writer", task }, fauxAssistantMessage("重放后的答复。")));
			const conv = await opened.harness.conversation(opened.conversationId, context);
			void conv!.submit({ type: "input", content: `${DISPATCH_PREFIX} test-writer 处理任务。` }, context);
			let childId: ConversationId | undefined;
			for (let i = 0; i < 100 && childId === undefined; i++) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				childId = (await listConversationIds(opened.harness)).find(
					(id) => id !== opened.conversationId && id !== ROOT_CONVERSATION_ID,
				);
			}
			expect(childId).toBeDefined();
			await opened.close();

			// 第二段：同一 SQLite storage 重开（models/registry 重建，router-restart.test.ts 同款）+ resume：
			// park 的调用重启不重跑工具代码——工具从 park 直接醒来续等子会话结算
			const second = await openRestartedHarness(storageFile);
			armSubagentRoute(second.faux, subagentRoute({ name: "test-writer", task }, fauxAssistantMessage("重放后的答复。")));
			try {
				// 子会话 run 续跑（resume 恢复 durable 任务）：任务书只出现一次（requestId 幂等，不重投）
				let childText = "";
				for (let i = 0; i < 100; i++) {
					childText = await transcriptText(second.harness, childId!);
					if (childText.includes("子代理任务")) break;
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				const occurrences = childText.split("子代理任务：崩溃重放校验").length - 1;
				expect(occurrences).toBe(1);
			} finally {
				await closeHarness(second.harness, opened.directory);
			}
		} catch (error) {
			await opened.close().catch(() => undefined);
			throw error;
		}
	});

	it("超时：timeoutMs 经 park 的 until 实现，超期醒来返回超时标记（wake.reason === expired）", async () => {
		const opened = await openSubagentHarness();
		try {
			await writeAgentDef(opened.directory, "test-writer", TEST_AGENT_DEF);
			// 子会话应答延迟 300ms > timeoutMs 50ms：until 先到期（expired），信号后到被丢弃（工具已 terminal）
			const slowAnswer = async () => {
				await new Promise((resolve) => setTimeout(resolve, 300));
				return fauxAssistantMessage("迟到的答复。");
			};
			armSubagentRoute(
				opened.faux,
				subagentRoute({ name: "test-writer", task: "子代理任务：慢答复。", timeoutMs: 50 }, slowAnswer()),
			);
			const conv = await opened.harness.conversation(opened.conversationId, context);
			await (await conv!.submit({ type: "input", content: `${DISPATCH_PREFIX} test-writer 处理任务。` }, context)).wait(context);
			const parentText = await transcriptText(opened.harness, opened.conversationId);
			expect(parentText).toContain("超时");
			expect(parentText).toContain("仍在后台运行");
		} finally {
			await opened.close();
		}
	});

	it("定义不存在：三级查找未命中返回错误文本，不建子会话", async () => {
		const opened = await openSubagentHarness();
		try {
			armSubagentRoute(
				opened.faux,
				subagentRoute(
					{ name: "no-such-agent", task: "子代理任务：不应执行。" },
					fauxAssistantMessage("不应被路由到。"),
				),
			);
			const conv = await opened.harness.conversation(opened.conversationId, context);
			await (await conv!.submit({ type: "input", content: `${DISPATCH_PREFIX} no-such-agent 处理任务。` }, context)).wait(context);
			const parentText = await transcriptText(opened.harness, opened.conversationId);
			expect(parentText).toContain("没有名为 no-such-agent 的 agent 定义");
			// 无子会话：仅 root + 工作会话
			expect(await listConversationIds(opened.harness)).toHaveLength(2);
		} finally {
			await opened.close();
		}
	});
});
