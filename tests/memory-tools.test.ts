// pi-memory 五工具换壳回归（durable-ext/memory.ts；durable-workbench 任务 1.3 的产物，此前零测试覆盖）。
// 回归点：edit / delete / rename 的引擎函数是 async——曾把 Promise 直接强转成 PiResult 交给同步读 content 的
// toDurable，三个工具静默返回空输出（tsc TS2352 暴露）。断言：五工具 execute 都返回带 output 的真实引擎结果，
// 且对 L2 临时目录的文件操作真实生效。
// 隔离纪律：scope 一律 L2 + 临时 cwd，不触碰 ~/.pi/agent/memory（L1）。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryTools } from "../durable-ext/memory";

type ToolResult = { output: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean };
type Executable = { name: string; execute: (args: unknown, api: unknown) => Promise<ToolResult> };
const tools = (MemoryTools as unknown as { tools: Executable[] }).tools;
function tool(name: string): Executable {
	const found = tools.find((item) => item.name === name);
	if (!found) throw new Error(`tool ${name} not registered`);
	return found;
}

const cwd = mkdtempSync(path.join(tmpdir(), "durable-memory-"));
const file = (name: string) => path.join(cwd, ".pi", "memory", name);
const api = { env: { cwd } };
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe("memory 五工具（durable-ext/memory.ts）", () => {
	it("五工具注册齐全", () => {
		expect(tools.map((item) => item.name).sort()).toEqual([
			"memory_delete",
			"memory_edit",
			"memory_index",
			"memory_rename",
			"memory_update",
		]);
	});

	it("update（同步引擎）→ edit / rename / delete（异步引擎）：结果带真实 output，文件操作对 L2 临时目录生效", async () => {
		const created = await tool("memory_update").execute(
			{ fileName: "demo--tech-vitest.md", content: "# demo\n\n旧内容\n", scope: "L2" },
			api,
		);
		expect(created.output.length).toBeGreaterThan(0);
		expect(created.isError).toBeFalsy();
		expect(readFileSync(file("demo--tech-vitest.md"), "utf8")).toContain("旧内容");

		// 异步引擎：await 后再交给 toDurable（回归点——修复前这里 output 为 undefined）
		const indexed = await tool("memory_index").execute({ scope: "L2" }, api);
		expect(indexed.output.length).toBeGreaterThan(0);
		const edited = await tool("memory_edit").execute(
			{ fileName: "demo--tech-vitest.md", oldText: "旧内容", newText: "新内容", scope: "L2" },
			api,
		);
		expect(edited.output.length).toBeGreaterThan(0);
		expect(readFileSync(file("demo--tech-vitest.md"), "utf8")).toContain("新内容");

		const renamed = await tool("memory_rename").execute(
			{ from: "demo--tech-vitest.md", to: "demo--tech-vitest=basic.md", scope: "L2" },
			api,
		);
		expect(renamed.output.length).toBeGreaterThan(0);
		expect(existsSync(file("demo--tech-vitest=basic.md"))).toBe(true);

		const removed = await tool("memory_delete").execute({ fileName: "demo--tech-vitest=basic.md", scope: "L2" }, api);
		expect(removed.output.length).toBeGreaterThan(0);
		expect(existsSync(file("demo--tech-vitest=basic.md"))).toBe(false);
	});

	it("edit 目标不存在：返回引擎的拒绝文案（❌ 开头），而不是空输出", async () => {
		const result = await tool("memory_edit").execute(
			{ fileName: "missing--tech-none.md", oldText: "a", newText: "b", scope: "L2" },
			api,
		);
		// 引擎的拒绝形态 = 纯文案（reject 不置 isError）——断言文案本身
		expect(result.output[0]?.text).toContain("❌");
		expect(result.output[0]?.text).toContain("目标不存在");
	});
});
