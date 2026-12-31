// 入口装配回归（change durable-router-owner-worker 5.1 run5 实证）：批 R2 把 OwnerReportExtension 从
// SubagentExtension 拆出时只改了夹具的 registry 装配、漏了 workbench.ts 入口——会话配置 extensions.add
// 存的是扩展名，只在 registry 已安装扩展里解析，owner 会话于是拿不到 report_to_router；而夹具自装扩展的
// 用例全绿拦不住。本用例用入口的同一装配函数（关掉 codegraph MCP 子进程）跑派单路径，守住
// 「入口装配 ≠ 夹具装配」。
// 隔离纪律：MemoryStorage + 手动钟 + faux 路由，绝不触碰 ~/.pi/durable/workbench.sqlite；真实装配里的
// PiContext / MemoryTools 会只读真实技能与记忆目录（系统提示词段），不写。
import { describe, expect, it } from "vitest";
import { OWNER_INSTRUCTIONS } from "../durable-ext/owner-instructions";
import { RouterDoc } from "../durable-ext/router-doc";
import { createWorkbenchRegistry } from "../durable-ext/workbench-registry";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { fauxAssistantMessage } from "./support/faux-chat";
import { makeRoute } from "./support/owner-harness";
import { armRoute, awaitSleepingRound, context, openRouterHarness } from "./support/router-harness";

describe("入口装配（durable-ext/workbench-registry.ts）", () => {
	it(
		"真实装配派出的 owner 会话持有回报写侧与 subagent 派发面；router 不持回报写侧",
		async () => {
			const opened = await openRouterHarness({ registry: await createWorkbenchRegistry({ codegraph: false }), scanSubmission: firstRoundSubmission() });
			armRoute(opened, makeRoute({ current: () => fauxAssistantMessage("收到。") }, "收到。"));
			await awaitSleepingRound(opened.harness, opened.taskId, 2);
			const doc = await opened.harness.snapshot(RouterDoc, context);
			const record = doc?.dispatches["c.md"];
			expect(record).toBeDefined();
			const owner = await opened.harness.conversation(record!.ownerConversationId, context);
			const ownerAgent = await owner!.agent(context);
			expect(ownerAgent.instructions).toBe(OWNER_INSTRUCTIONS);
			const ownerExtensionNames = ownerAgent.extensions.map((extension) => extension.name);
			// 这一条就是 run5 真机上断掉的：owner 拿不到 report_to_router（扩展名 workbench-owner-report 未解析）
			expect(ownerExtensionNames).toContain("workbench-owner-report");
			expect(ownerExtensionNames).toContain("workbench-subagent");
			const routerConv = await opened.harness.conversation(opened.conversationId, context);
			const routerExtensionNames = (await routerConv!.agent(context)).extensions.map((extension) => extension.name);
			expect(routerExtensionNames).not.toContain("workbench-owner-report");
			expect(routerExtensionNames).toContain("workbench-subagent");
			await opened.harness.close(context);
		},
		30_000,
	);
});
