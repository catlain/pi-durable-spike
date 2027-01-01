// durable-ext 宿主路径推导断言（change durable-ext-path-derivation tasks 3.1–3.3）。
// 守的规范面：三处宿主路径从簇根 / homedir 动态推导而来，不写死含用户名的绝对路径
// （spec: durable-session-hierarchy「durable-ext 的宿主路径由簇根 / homedir 推导」）。
// 断言形态（design D3）：一律断言等式关系，SHALL NOT assert 目标目录 / 文件在盘存在——
// 存在性随检出 / 机器变化，会假失败，也会在同机上掩盖推导错误（写死绝对路径同样能过）。
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CODE_GRAPH_BIN, resolveCodeGraphBin } from "../durable-ext/codegraph-mcp";
import { MEMORY_SRC } from "../durable-ext/memory";
import { CLUSTER_ROOT } from "../durable-ext/paths";
import { RULES_DIR } from "../durable-ext/shepherd";

/**
 * 「值不含用户绝对路径字面量」的可判定形式（tasks 3.1 / design D3）。**不用** `/Users[\\/]/` 正则扫运行期值：
 * 本机检出就在 `C:\Users\Administrator\.pi\agent.worktrees\...` 下，`CLUSTER_ROOT` 自身含 `Users` 段，
 * 那样会假红（design D3 原话也提示：「或断言不以 homedir() 下的用户名段开头」）。
 * 取后一种形态：簇内派生值必须落在 `CLUSTER_ROOT` 之下（而与机器的用户目录无关）——硬编码某个
 * `C:/Users/<name>/...` 字面量在换 worktree 检出 / 换机器时会脱离 CLUSTER_ROOT，等式即红。
 */
const underClusterRoot = (p: string): boolean => {
	const rel = p.slice(CLUSTER_ROOT.length);
	return p.startsWith(CLUSTER_ROOT) && !/[\\/]Users[\\/]/i.test(rel);
};

describe("durable-ext 路径推导（tasks 3.1：簇内岛仓资产经 CLUSTER_ROOT 推导）", () => {
	it('MEMORY_SRC === resolve(CLUSTER_ROOT, "pi-memory")（等式关系，不看盘上是否存在）', () => {
		expect(MEMORY_SRC).toBe(resolve(CLUSTER_ROOT, "pi-memory"));
	});

	it('RULES_DIR === resolve(CLUSTER_ROOT, "pi-shepherd")（等式关系，不看盘上是否存在）', () => {
		expect(RULES_DIR).toBe(resolve(CLUSTER_ROOT, "pi-shepherd"));
	});

	it("两值由 CLUSTER_ROOT 派生，不含写死的用户目录段（换机器 / 换用户名仍成立）", () => {
		expect(underClusterRoot(MEMORY_SRC)).toBe(true);
		expect(underClusterRoot(RULES_DIR)).toBe(true);
	});
});

describe("durable-ext 路径推导（tasks 3.2：CODE_GRAPH_BIN 两分支）", () => {
	const fallback = join(homedir(), ".cache", "code-graph", "bin", "code-graph-mcp-fork.exe");

	it("env 分支：设 CODE_GRAPH_MCP_BIN 时取该值（期望值取自同一变量，非字面量常量）", () => {
		// 期望值来源 = 传入的同一 env 对象里的 CODE_GRAPH_MCP_BIN（tasks 3.2：SHALL NOT 写字面量常量自证）。
		// 纯函数传参形态，不改进程 env、不依赖模块初始化时机。
		const env: NodeJS.ProcessEnv = { CODE_GRAPH_MCP_BIN: "X:/custom-deploy/code-graph-mcp-fork.exe" };
		expect(resolveCodeGraphBin(env, homedir())).toBe(env.CODE_GRAPH_MCP_BIN);
	});

	it('回退分支：未设 CODE_GRAPH_MCP_BIN 时等于 join(homedir(), ".cache", "code-graph", "bin", "code-graph-mcp-fork.exe")', () => {
		// 期望值现算（Windows 上 join 产出反斜杠，不可写字面量）；「不设」与「空串」两种形态同口径
		expect(resolveCodeGraphBin({}, homedir())).toBe(fallback);
		expect(resolveCodeGraphBin({ CODE_GRAPH_MCP_BIN: "" }, homedir())).toBe(fallback);
		expect(resolveCodeGraphBin({ CODE_GRAPH_MCP_BIN: undefined }, homedir())).toBe(fallback);
	});

	it("模块常量 CODE_GRAPH_BIN 与解析函数同口径（未设 env 时 === 回退值，已设时 === env 值）", () => {
		// 常量在 import 时求值（design D2：只在模块初始化读一次）——用 import 时刻的 process.env 现算期望，
		// 不改写 process.env，避免用例间互相污染。
		const expected = process.env.CODE_GRAPH_MCP_BIN || fallback;
		expect(CODE_GRAPH_BIN).toBe(expected);
		expect(CODE_GRAPH_BIN).toBe(resolveCodeGraphBin(process.env, homedir()));
	});
});

describe("durable-ext 路径推导（tasks 3.3：断言形态纪律）", () => {
	it("三处断言均为等式关系，无盘上存在性依赖（本文件不 import existsSync / statSync 一类 IO 判据）", () => {
		expect(MEMORY_SRC).toBe(resolve(CLUSTER_ROOT, "pi-memory"));
		expect(RULES_DIR).toBe(resolve(CLUSTER_ROOT, "pi-shepherd"));
		expect(resolveCodeGraphBin({}, homedir())).toBe(
			join(homedir(), ".cache", "code-graph", "bin", "code-graph-mcp-fork.exe"),
		);
	});
});
