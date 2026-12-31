// 会话全量列表测试（change durable-router-owner-worker 5.1 run5：网页侧栏看不到程序创建的 router / owner /
// subagent 子会话——workbench.index 只登记网页「新建」的会话）。断言面对齐 durable-ext/conversation-list.ts
// 头注的角色判定：按会话创建者边与 router 状态 doc 判定、不猜语义；root 会话不列。
// 隔离纪律：MemoryStorage + 手动钟 + faux 路由，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { describe, expect, it } from "vitest";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { listAllConversations } from "../durable-ext/conversation-list";
import { RouterDoc } from "../durable-ext/router-doc";
import { fauxAssistantMessage } from "./support/faux-chat";
import { makeRoute } from "./support/owner-harness";
import { armRoute, awaitSleepingRound, context, openRouterHarness } from "./support/router-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import {
	armSubagentRoute,
	openSubagentHarness,
	subagentRoute,
	TEST_AGENT_DEF,
	writeAgentDef,
} from "./support/subagent-harness";

describe("会话全量列表（durable-ext/conversation-list.ts）", () => {
	it("router / owner 按状态 doc 判定角色并带一句话现状；root 会话不列", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, makeRoute({ current: () => fauxAssistantMessage("收到。") }, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches["c.md"];
		const list = await listAllConversations(opened.harness, context, new Map());
		expect(list.map((c) => c.id)).not.toContain(ROOT_CONVERSATION_ID);
		const router = list.find((c) => c.role === "router");
		expect(router).toMatchObject({ id: opened.conversationId, title: "Router", running: false });
		expect(router?.note).toMatch(/^睡眠至 \d\d:\d\d$/);
		const owner = list.find((c) => c.role === "owner");
		expect(owner).toMatchObject({
			id: record!.ownerConversationId,
			title: "owner · c",
			running: false,
			note: `${record!.route} · dispatched · 第 1 轮`,
		});
		expect(list).toHaveLength(2);
		await opened.harness.close(context);
	});

	it("task-owned 且不属分派台账的子会话判 worker；网页手建的 ownerless 会话判 default 并取索引标题", async () => {
		const opened = await openSubagentHarness();
		try {
			await writeAgentDef(opened.directory, "test-writer", TEST_AGENT_DEF);
			armSubagentRoute(
				opened.faux,
				subagentRoute({ name: "test-writer", task: "子代理任务：起草一段草稿。" }, fauxAssistantMessage("草稿已完成，请查收。")),
			);
			const conv = await opened.harness.conversation(opened.conversationId, context);
			await (await conv!.submit({ type: "input", content: "请派发 test-writer 处理任务。" }, context)).wait(context);
			const list = await listAllConversations(opened.harness, context, new Map([[opened.conversationId, "网页手建会话"]]));
			expect(list.map((c) => c.id)).not.toContain(ROOT_CONVERSATION_ID);
			expect(list).toHaveLength(2);
			expect(list.find((c) => c.id === opened.conversationId)).toMatchObject({
				role: "default",
				title: "网页手建会话",
				running: false,
			});
			const worker = list.find((c) => c.id !== opened.conversationId);
			expect(worker).toMatchObject({ role: "worker", title: "worker · 子代理", running: false });
			expect(worker?.note).toBeUndefined();
		} finally {
			await opened.close();
		}
	});
});
