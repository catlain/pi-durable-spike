// backlog 五工具换壳回归（durable-ext/backlog.ts；批 T 任务 6.17，design D16 ③：工具壳对齐 pi-backlog
// HEAD 三态）。断言面对齐 specs/durable-router-orchestration「工具壳行为与引擎一致」：
// - 一条龙：add → edit status=in_progress → list(open) 带 [进行中 标注 → list(available) 不含该条 →
//   list(in_progress) 含 → close → list(closed) 含（五档过滤 + 标注随引擎同步生效）；
// - closed 条目经 edit 翻状态被拒（引擎文案：closed 不可经 edit reopen，无 reopen 通道）。
// 隔离纪律：scope 一律 project + 临时 cwd，不触碰 ~/.pi/agent/backlog（全局层）。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BacklogTools } from "../durable-ext/backlog";

type ToolResult = { output: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean };
type Executable = { name: string; execute: (args: unknown, api: unknown) => Promise<ToolResult> };
const tools = (BacklogTools as unknown as { tools: Executable[] }).tools;
function tool(name: string): Executable {
	const found = tools.find((item) => item.name === name);
	if (!found) throw new Error(`tool ${name} not registered`);
	return found;
}

const cwd = mkdtempSync(path.join(tmpdir(), "durable-backlog-"));
const entryFile = (name: string) => path.join(cwd, ".pi", "backlog", name);
const api = { env: { cwd } };
const PROGRESS =
	"工具壳一条龙夹具条目：验证 backlog_edit status 翻转与 backlog_list 五档过滤随引擎同步生效。" +
	"本条目不承载任何真实待办，仅由 tests/backlog-tools.test.ts 在临时目录内创建并于用例结束后删除，" +
	"属纯测试数据，无须任何人处理或跟进。";

async function addEntry(): Promise<string> {
	const created = await tool("backlog_add").execute(
		{ what: "工具壳一条龙用例", progress: PROGRESS, anchors: "tests/backlog-tools.test.ts 单元夹具", scope: "project" },
		api,
	);
	expect(created.isError).toBeFalsy();
	const details = created.details as { fileName?: string } | undefined;
	if (details?.fileName === undefined) throw new Error(`addEntry 失败：${JSON.stringify(created.output)}`);
	return details.fileName;
}

const statusOf = (fileName: string): string => {
	const match = readFileSync(entryFile(fileName), "utf-8").match(/^- 状态: (.+)$/m);
	return match?.[1] ?? "";
};

afterAll(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("backlog 工具壳（durable-ext/backlog.ts，批 T 6.17）", () => {
	it("一条龙：add → edit in_progress → list 五档过滤与 [进行中] 标注 → close → closed 可见", async () => {
		const fileName = await addEntry();
		expect(statusOf(fileName)).toBe("open");

		// edit status=in_progress：承接翻转落盘
		const flipped = await tool("backlog_edit").execute(
			{ fileName, scope: "project", status: "in_progress" },
			api,
		);
		expect(flipped.isError).toBeFalsy();
		expect(statusOf(fileName)).toBe("in_progress");

		// list(open)：含 in_progress 条目，带 [进行中 标注（引擎新语义：open = 非 closed 全可见）
		const openList = await tool("backlog_list").execute({ scope: "project", status: "open" }, api);
		const openText = openList.output[0]?.text ?? "";
		expect(openText).toContain(fileName);
		expect(openText).toContain("[进行中");

		// list(available)：open 且未进行中——该条目不再出现（挑没人跟的任务的口径）
		const availableList = await tool("backlog_list").execute({ scope: "project", status: "available" }, api);
		expect(availableList.output[0]?.text ?? "").not.toContain(fileName);

		// list(in_progress)：只看在途——该条目在列
		const inProgressList = await tool("backlog_list").execute({ scope: "project", status: "in_progress" }, api);
		expect(inProgressList.output[0]?.text ?? "").toContain(fileName);

		// close 核销 → list(closed) 显式可见（考古口径）
		const closed = await tool("backlog_close").execute({ fileName, scope: "project" }, api);
		expect(closed.isError).toBeFalsy();
		expect(statusOf(fileName)).toBe("closed");
		const closedList = await tool("backlog_list").execute({ scope: "project", status: "closed" }, api);
		expect(closedList.output[0]?.text ?? "").toContain(fileName);
	});

	it("closed 条目经 edit 翻状态被拒（引擎文案：closed 不可经此 reopen）", async () => {
		const fileName = await addEntry();
		await tool("backlog_close").execute({ fileName, scope: "project" }, api);
		const rejected = await tool("backlog_edit").execute(
			{ fileName, scope: "project", status: "in_progress" },
			api,
		);
		const text = rejected.output[0]?.text ?? "";
		expect(text).toContain("❌");
		expect(text).toContain("closed 条目不可经 edit 改状态");
		expect(statusOf(fileName)).toBe("closed");
	});
});
