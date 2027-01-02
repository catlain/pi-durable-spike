// shepherd 扩展 rtk 改写分支的 isRtkAvailable 门（backlog 20270101-163042-6c）。
// 守的面：rewrite 分支在 isRtkAvailable() 为假时 SHALL continue，不再给 bash 命令加 `rtk ` 前缀。
// 缺陷形态：`if (!isRtkAvailable) continue;`——取函数对象不加括号，`!fn` 恒 false，门永不关。
//
// 夹具策略：shepherd.ts 是薄接线（hook 回调里直接调 shepherd-engine.js 的具名导出）。
// 这里 mock 掉 shepherd-engine.js（ESM 命名空间只读，故用 getter 把 isRtkAvailable 换成读 rtkGate 的假面），
// 同时把 loadRules 换成一条最小 rewrite 规则——不读真实 rules.json（宿主仓资产，worktree 检出未必有）。
import { describe, expect, it, vi } from "vitest";

const SAMPLE_COMMAND = "git --version";

/** 可注入的 isRtkAvailable 假面：测试逐条改 available 的值。 */
const rtkGate = vi.hoisted(() => ({
	available: false,
}));

/**
 * 最小 rewrite 规则（只 action=rewrite + 命中的 pattern，其它门（isSubagent / ruleMatches）天然放行）。
 * `_compiled` 必需：真 loadRules 里由 compileRules() 编译正则，这里直给规则，故自行带上编译产物。
 */
const REWRITE_RULE = vi.hoisted(() => ({
	hook: "tool_call",
	tool: "bash",
	action: "rewrite",
	pattern: "^git ",
	comment: "rtk 改写测试规则",
	_compiled: /^git /,
}));

vi.mock("../durable-ext/shepherd-engine.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/shepherd-engine.js")>();
	return {
		...actual,
		// 每次调用都读 rtkGate.available（模拟真 isRtkAvailable() 的按需探测结果）
		get isRtkAvailable() {
			return () => rtkGate.available;
		},
		loadRules: () => [REWRITE_RULE],
	};
});

const { Shepherd } = await import("../durable-ext/shepherd");

type BeforeTool = (
	call: { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> },
	api: { conversationId: number },
) => Promise<unknown> | unknown;

const beforeTool = (Shepherd.hooks?.[0]?.handlers as { beforeTool: BeforeTool }).beforeTool;

describe("shepherd rtk 改写分支（backlog 20270101-163042-6c：isRtkAvailable 缺调用括号）", () => {
	it("isRtkAvailable() 为假 → 不加 rtk 前缀（rewrite 分支 continue）", async () => {
		rtkGate.available = false;
		const result = await beforeTool(
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: SAMPLE_COMMAND } },
			{ conversationId: 1 },
		);
		expect((result as { arguments?: unknown } | undefined)?.arguments).toBeUndefined();
	});

	it("isRtkAvailable() 为真 → 返回 rtk 前缀的 arguments", async () => {
		rtkGate.available = true;
		const result = (await beforeTool(
			{ type: "toolCall", id: "c2", name: "bash", arguments: { command: SAMPLE_COMMAND } },
			{ conversationId: 2 },
		)) as { arguments?: { command?: string } } | undefined;
		expect(result?.arguments?.command).toBe(`rtk ${SAMPLE_COMMAND}`);
	});
});
