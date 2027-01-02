// Pi Durable 扩展：pi-shepherd 规则引擎（esbuild 打包成 shepherd-engine.js）接到 beforeTool hook
// 只搬 tool_call 规则（12 block / 6 notify / 1 rewrite）；其它 hook（tool_result / agent_end / before_provider_request / message_end）后续再移
import { resolve } from "node:path";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { CLUSTER_ROOT } from "./paths.ts";
import {
	StateTracker,
	buildBuiltinContext,
	getMatchTargets,
	isRtkAvailable,
	isSubagent,
	loadRules,
	ruleMatches,
	toolMatches,
} from "./shepherd-engine.js";

// 全局规则目录（pi-shepherd 仓的 rules.json + 项目级 .pi/extensions/shepherd-rules.json 由 loadRules 拼）；
// 目录由簇根推导，不写死用户绝对路径
export const RULES_DIR = resolve(CLUSTER_ROOT, "pi-shepherd");

interface ToolState {
	hasEdits: boolean;
	// esbuild 产物里 StateTracker 是变量（var X = class {...}），没有类型侧——实例类型经 InstanceType 取
	tracker: InstanceType<typeof StateTracker>;
}

// 按会话隔离：状态与 pi 版一致（内存态，重启重置）
const states = new Map<number, ToolState>();
function stateOf(conversationId: number): ToolState {
	let state = states.get(conversationId);
	if (!state) {
		state = { hasEdits: false, tracker: new StateTracker() };
		states.set(conversationId, state);
	}
	return state;
}

export const Shepherd = defineExtension({
	name: "shepherd",
	hooks: [
		hook(ToolTask, {
			beforeTool: async (call, api) => {
				const state = stateOf(api.conversationId);
				if (call.name === "edit" || call.name === "write") state.hasEdits = true;

				// 引擎为无类型 JS 打包产物：规则形状就地标注
				const rules = loadRules(RULES_DIR).filter(
					(r: { hook: string; tool: string }) => r.hook === "tool_call" && toolMatches(r.tool, call.name),
				);
				if (rules.length === 0) return undefined;

				const event = { toolName: call.name, input: call.arguments };
				const targets = getMatchTargets(call.name, event as never, "tool_call");
				if (!targets || Object.keys(targets).length === 0) return undefined;

				for (const rule of rules) {
					if (isSubagent() && rule.subagent === false) continue;
					const builtinCtx = buildBuiltinContext(state, { toolInput: call.arguments });
					if (!ruleMatches(rule, targets, builtinCtx, call.name)) continue;

					if (rule.action === "block") {
						// 与 pi-shepherd 同源：blockedCommandKeys 取原入参 command（非脱敏文本）
						const command = (call.arguments as { command?: unknown })?.command;
						if (typeof command === "string") state.tracker.addBlockedCommandKey(command);
						return { block: `⛔ shepherd: ${rule.reason}` };
					}

					if (rule.action === "rewrite" && call.name === "bash") {
						if (!isRtkAvailable()) continue;
						const cmd = targets.command;
						if (cmd && !cmd.startsWith("rtk ")) {
							return { arguments: { ...call.arguments, command: `rtk ${cmd}` } };
						}
					}

					if (rule.action === "notify") {
						// MVP：没有 UI / 提示注入，先落日志
						console.log(`[shepherd:notify] ${rule.comment}: ${rule.reason}`);
					}
				}
				return undefined;
			},
		}),
	],
});
