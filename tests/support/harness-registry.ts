// router 夹具的最小 registry 装配（从 router-harness.ts 拆出，shepherd 200 行阈值）。
// 与 workbench.ts 入口装配的差异由 tests/workbench-registry.test.ts 用真实装配另行守住——
// 5.1 run5 实证：夹具自装 OwnerReportExtension 而入口漏装时，夹具用例全绿、真机 owner 却拿不到 report_to_router。
import { createRegistry } from "@earendil-works/pi-durable";
import { QuestionExtension } from "../../durable-ext/question";
import { RouterExtension } from "../../durable-ext/router";
import { RouterScanSubmitExtension } from "../../durable-ext/router-submit";
import { OwnerReportExtension, SubagentExtension } from "../../durable-ext/subagent";

export type HarnessRegistry = ReturnType<typeof createRegistry>;

export function harnessRegistry(): HarnessRegistry {
	const registry = createRegistry();
	registry.install(RouterExtension);
	// 扫描结论提交扩展（批 T 任务 6.18，design D17）：与 workbench-registry.ts 装配同源（configure add
	// 只解析已装扩展，不装则 router 会话拿不到 submit_scan_result）
	registry.install(RouterScanSubmitExtension);
	registry.install(SubagentExtension);
	// 批 R2 任务 6.11 拆分：report_to_router 独立扩展（router 会话 remove 它，owner 会话 add）
	registry.install(OwnerReportExtension);
	registry.install(QuestionExtension);
	return registry;
}
