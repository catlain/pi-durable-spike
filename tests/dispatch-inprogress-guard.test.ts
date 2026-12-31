// in_progress 不派守卫测试（durable-ext/dispatch-brief.ts collectDispatchCandidates；批 T 任务 6.17，
// design D16 ④）。断言面：
// - 单元（纯函数）：to_dispatch 列入在途条目 → 剔除不派、留痕「条目 in_progress（已有人承接），不派」；
//   守卫参数缺省（老调用形态）不改变既有行为；
// - 集成（dispatch 相位）：真实在途条目被 router 列入 to_dispatch → 台账无分派（循环照常推进）。
// 隔离纪律：项目层条目 + 临时 cwd；全局层目录只读（resolveBacklogDir 对不存在目录返回空，不触碰真实挂账）。
import { afterEach, describe, expect, it } from "vitest";
import { collectDispatchCandidates } from "../durable-ext/dispatch-brief";
import { executeAdd, executeEdit } from "../durable-ext/backlog-engine.js";
import type { ClassificationEntry } from "../durable-ext/scan-contract";
import type { PiResult } from "../durable-ext/shared";
import { firstRoundSubmission, singleNeedsDispatchSubmission } from "./support/scan-fixtures";
import { armRoute, awaitSleepingRound, context, openRouterHarness, routerRoute } from "./support/router-harness";
import { RouterDoc } from "../durable-ext/router-doc";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

/** 假留痕通道（collectDispatchCandidates 的 ReportSink 形态）。 */
function fakeSink(): { messages: string[]; sink: { report: (error: Error) => void } } {
	const messages: string[] = [];
	return { messages, sink: { report: (error) => messages.push(error.message) } };
}

const NEEDS: ClassificationEntry[] = [{ file: "c.md", category: "needs_dispatch", note: "无人认领" }];

/** to_dispatch 只列 c.md 的提交形态（6.18 design D17：dispatch 相位的守卫输入）。 */
const TO_DISPATCH_C = singleNeedsDispatchSubmission("c.md").toDispatch;

/** 经真实引擎挂一条项目层条目并翻 in_progress，返回文件名。 */
function addInProgressEntry(cwd: string): string {
	const added = executeAdd(
		{ what: "守卫夹具条目", progress: "守卫集成夹具：条目已先翻 in_progress，用于验证 router 将在途条目列入 to_dispatch 时被程序确定性剔除、不建分派（在途不派，防误派撞车）。本条目属纯测试数据，仅由测试在临时目录创建并于用例结束后删除，无须任何人处理或跟进。", anchors: "tests/dispatch-inprogress-guard.test.ts 集成夹具", scope: "project" },
		cwd,
	) as PiResult;
	const fileName = (added.details as { fileName?: string }).fileName;
	if (fileName === undefined) throw new Error(`addEntry 失败：${JSON.stringify(added.content)}`);
	executeEdit({ fileName, scope: "project", status: "in_progress" }, cwd);
	return fileName;
}

afterEach(cleanupTempDirs);

describe("in_progress 不派守卫（批 T 6.17，design D16 ④）", () => {
	it("单元：to_dispatch 列入在途条目 → 剔除进留痕（理由写明已有人承接），候选为空", () => {
		const { messages, sink } = fakeSink();
		const candidates = collectDispatchCandidates(1, NEEDS, TO_DISPATCH_C, sink, new Set(["c.md"]));
		expect(candidates).toEqual([]);
		expect(messages.join("\n")).toContain("in_progress 条目 [c.md]");
		expect(messages.join("\n")).toContain("已有人承接");
	});

	it("单元：守卫参数缺省（既有调用形态）→ 照常通过，行为不变", () => {
		const { messages, sink } = fakeSink();
		const candidates = collectDispatchCandidates(1, NEEDS, TO_DISPATCH_C, sink);
		expect(candidates).toBeDefined();
		expect(candidates?.map((item) => item.file)).toEqual(["c.md"]);
		expect(messages.join("\n")).not.toContain("in_progress");
	});

	it("集成：在途条目被提交列入 to_dispatch → dispatch 相位守卫剔除、台账无分派，循环照常进 sleeping", async () => {
		const cwd = tempDir("durable-guard-harness-");
		const fileName = addInProgressEntry(cwd);
		// submission 直写（提交时点校验被拒的形态到不了 dispatch；这里验证防御纵深：提交时点 open、
		// dispatch 时点已翻在途的真实窗口，守卫按当下盘面剔除不派，6.17 design D16 ④ / 6.18 design D17）
		const opened = await openRouterHarness({
			cwd,
			scanSubmission: firstRoundSubmission(singleNeedsDispatchSubmission(fileName)),
		});
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 分类结论照写回；派单被守卫剔除（在途不派），台账为空
		expect(doc?.classifications[fileName]).toMatchObject({ category: "needs_dispatch", round: 1 });
		expect(Object.keys(doc?.dispatches ?? {})).toEqual([]);
		await opened.harness.close(context);
	});
});
