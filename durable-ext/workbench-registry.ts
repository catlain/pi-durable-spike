// 工作台 registry 装配——单一装配源：workbench.ts 入口与 tests/workbench-registry.test.ts 共用。
// 背景（change durable-router-owner-worker 5.1 run5 真机实证）：批 R2 把 OwnerReportExtension 从
// SubagentExtension 拆出时只改了测试夹具的装配、漏了入口——会话配置 extensions.add 存的是扩展名，
// 只在 registry 已安装的扩展里解析，owner 会话于是拿不到 report_to_router，而夹具自装扩展的用例全绿。
// 装配收口到本函数后，由走真实装配的派单用例守住「入口装配 ≠ 夹具装配」。
// OwnerReportExtension 必须在 registry 层安装：router 会话 configure remove（router.ts）、owner 会话
// configure add（router-dispatch.ts）、网页手建会话 configure remove（workbench.ts）三处都以它为前提。
import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { PiContext } from "./pi-context.ts";
import { Shepherd } from "./shepherd.ts";
import { BacklogTools } from "./backlog.ts";
import { MemoryTools } from "./memory.ts";
import { TodoTool } from "./todo.ts";
import { QuestionExtension } from "./question.ts";
import { RouterExtension } from "./router.ts";
import { RouterScanSubmitExtension } from "./router-submit.ts";
import { OwnerReportExtension, SubagentExtension } from "./subagent.ts";
import { codeGraphExtension } from "./codegraph-mcp.ts";

export type WorkbenchRegistry = ReturnType<typeof createRegistry>;

/** 安装顺序 = 缺省扩展选择顺序（系统提示词各段的先后随之），改动顺序须复核 durable-workbench Design Note §2。 */
export async function createWorkbenchRegistry(options: { readonly codegraph?: boolean } = {}): Promise<WorkbenchRegistry> {
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(PiContext);
	registry.install(Shepherd);
	registry.install(BacklogTools);
	registry.install(MemoryTools);
	registry.install(TodoTool);
	registry.install(QuestionExtension);
	registry.install(RouterExtension);
	// 扫描结论提交工具（批 T 任务 6.18，design D17）：只装 router 会话（ensureRouterSession configure add；
	// owner 会话建时 remove）。registry 层必须安装：configure extensions.add 存扩展名、只在已装扩展里解析
	//（run5 实证，见本文件头注释）。
	registry.install(RouterScanSubmitExtension);
	registry.install(SubagentExtension);
	// 回报写侧（report_to_router）：只注册工具、不产生提示词段；router 会话与网页手建会话各自 configure remove
	registry.install(OwnerReportExtension);
	if (options.codegraph ?? true) {
		// code-graph MCP 桥：连 stdio MCP，把 7 个工具注册为 mcp__code_graph__*（测试关闭：不起子进程）
		const mcp = await codeGraphExtension();
		registry.install(mcp.extension);
		process.on("exit", () => mcp.close());
	}
	return registry;
}
