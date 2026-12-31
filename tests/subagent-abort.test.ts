// subagent 父会话 abort 边界测试（change durable-router-owner-worker 任务 6.12，design D14 ③）。
// 从 subagent.test.ts 拆出（200 行阈值）；subagent 工具本体用例见 tests/subagent.test.ts，
// router 形态的 abort 边界见 tests/router-abort.test.ts。
// 断言面对齐 specs/durable-session-hierarchy Scenario「父会话停止不杀子会话」：
// 对父会话 abort（非 background 变体）的撤销面不越 background 边界——子会话由
// per-call background anchor 拥有，继续运行至结算。
// 隔离纪律：MemoryStorage + 临时目录（subagent-harness 同款）。
import type { ConversationId } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "./support/faux-chat";
import { describe, expect, it } from "vitest";
import {
	TEST_AGENT_DEF,
	context,
	listConversationIds,
	openSubagentHarness,
	subagentRoute,
	transcriptText,
	writeAgentDef,
	armSubagentRoute,
} from "./support/subagent-harness";

const DISPATCH_PREFIX = "请派发";

describe("subagent 父会话 abort 边界（durable-session-hierarchy「父会话停止不杀子会话」）", () => {
	it("对父会话 abort 后子会话继续运行至结算（撤销面不越 background 边界）", async () => {
		const opened = await openSubagentHarness();
		try {
			await writeAgentDef(opened.directory, "test-writer", TEST_AGENT_DEF);
			// 子会话应答延迟 400ms：childId 出现后立即 abort，仍在应答到达前——观测「父停子续跑」窗口
			const slowAnswer = async () => {
				await new Promise((resolve) => setTimeout(resolve, 400));
				return fauxAssistantMessage("父会话停止后子会话仍结算的答复。");
			};
			armSubagentRoute(
				opened.faux,
				subagentRoute({ name: "test-writer", task: "子代理任务：父停止边界。" }, slowAnswer()),
			);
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

			// 对父会话 abort（「停止」按钮形态，非 background 变体）：撤销面不越 background 边界——
			// 子会话由 per-call background anchor 拥有，不被撤销（至多撤销父会话自身的 run）
			const abortResult = await conv!.abort(context);
			expect(abortResult.withdrawn.length).toBeLessThanOrEqual(1);

			// 子会话继续运行至结算：延迟应答照常到达、答复落子 transcript（run 不被打断为 aborted）
			let childText = "";
			for (let i = 0; i < 100; i++) {
				childText = await transcriptText(opened.harness, childId!);
				if (childText.includes("仍结算的答复")) break;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(childText).toContain("仍结算的答复");
		} finally {
			await opened.close();
		}
	});
});
