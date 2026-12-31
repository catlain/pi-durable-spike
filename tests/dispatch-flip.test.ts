// 派单即翻 in_progress + 对账补翻测试（durable-ext/router-dispatch.ts / router-close.ts；批 T 任务 6.17，
// design D16 ⑤）。断言面（任务书「翻状态」）：
// - 派单后条目状态 = in_progress，flipNote 留痕「已翻 in_progress」（真实条目 + 真实引擎，不 mock 引擎）；
// - 对账：手工把条目退回 open 后再跑一轮 dispatch 相位 → 重新翻为 in_progress（幂等补翻覆盖崩溃窗口）；
// - 条目不存在：翻转失败不抛不阻断，flipNote 留痕引擎文案，分派照常建立、循环照常推进。
// 隔离纪律：项目层条目 + 临时 cwd（openRouterHarness({ cwd })）；全局层只读。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeAdd, executeEdit } from "../durable-ext/backlog-engine.js";
import { RouterDoc } from "../durable-ext/router-doc";
import type { PiResult } from "../durable-ext/shared";
import { armRoute, awaitSleepingRound, context, nextRound, openRouterHarness, routerRoute } from "./support/router-harness";
import { firstRoundSubmission, singleNeedsDispatchSubmission } from "./support/scan-fixtures";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

/** 经真实引擎挂一条项目层条目，返回生成的文件名。 */
function addEntry(cwd: string): string {
	const added = executeAdd(
		{ what: "派单即翻夹具条目", progress: "翻转集成夹具：验证派单后条目状态被程序翻为 in_progress、对账补翻幂等。本条目属纯测试数据，仅由测试在临时目录创建并于用例结束后删除，无须任何人处理或跟进。", anchors: "tests/dispatch-flip.test.ts 集成夹具", scope: "project" },
		cwd,
	) as PiResult;
	const fileName = (added.details as { fileName?: string }).fileName;
	if (fileName === undefined) throw new Error(`addEntry 失败：${JSON.stringify(added.content)}`);
	return fileName;
}

/** 条目文件的当前状态值（- 状态: 行）。 */
const statusOf = (cwd: string, fileName: string): string => {
	const match = readFileSync(join(cwd, ".pi", "backlog", fileName), "utf-8").match(/^- 状态: (.+)$/m);
	return match?.[1] ?? "";
};

/** 面向单一 needs_dispatch 条目的提交形态（6.18 design D17：结论经 doc.scanSubmission 注入）。 */
const submissionFor = (fileName: string) => firstRoundSubmission(singleNeedsDispatchSubmission(fileName));

afterEach(cleanupTempDirs);

describe("派单即翻 in_progress + 对账（批 T 6.17，design D16 ⑤）", () => {
	it("派单后条目状态 = in_progress，flipNote 留痕「已翻 in_progress」", async () => {
		const cwd = tempDir("durable-flip-dispatch-");
		const fileName = addEntry(cwd);
		expect(statusOf(cwd, fileName)).toBe("open");
		const opened = await openRouterHarness({ cwd, scanSubmission: submissionFor(fileName) });
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches[fileName];
		expect(record).toMatchObject({ status: "dispatched", round: 1 });
		// 派单即翻：条目文件已被翻为 in_progress，台账留痕成功文案
		expect(statusOf(cwd, fileName)).toBe("in_progress");
		expect(record?.flipNote).toContain("项目层：已翻 in_progress");
		await opened.harness.close(context);
	});

	it("对账：手工退回 open 后再跑一轮 dispatch 相位 → 重新翻为 in_progress（幂等补翻）", async () => {
		const cwd = tempDir("durable-flip-reconcile-");
		const fileName = addEntry(cwd);
		const opened = await openRouterHarness({ cwd, scanSubmission: submissionFor(fileName) });
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		expect(statusOf(cwd, fileName)).toBe("in_progress");

		// 模拟「台账已记而翻转未落」的崩溃窗口：手工把条目退回 open（owner 失联退回同款引擎调用）
		executeEdit({ fileName, scope: "project", status: "open" }, cwd);
		expect(statusOf(cwd, fileName)).toBe("open");

		// 下一轮 dispatch 相位开头对账：非 closed 分派对应条目仍 open → 补翻
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(statusOf(cwd, fileName)).toBe("in_progress");
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches[fileName];
		expect(record?.flipNote).toContain("项目层：已翻 in_progress");
		await opened.harness.close(context);
	});

	it("条目不存在：翻转失败不抛不阻断，flipNote 留痕，分派照常建立、循环照常推进", async () => {
		const cwd = tempDir("durable-flip-missing-");
		const opened = await openRouterHarness({ cwd, scanSubmission: submissionFor("20990101-000000-zz.md") });
		// 指向不存在的条目文件（两层都没有——引擎「未找到」文案形态；submission 直写不校验，防御纵深由翻转留痕验证）
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches["20990101-000000-zz.md"];
		expect(record).toMatchObject({ status: "dispatched", round: 1 });
		expect(record?.flipNote).toContain("翻 in_progress 失败");
		// 循环未被翻转失败卡死：已在第 2 轮 sleeping（awaitSleepingRound 已断言），可继续推进
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		await opened.harness.close(context);
	});
});
