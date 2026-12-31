// submit_scan_result 工具集成测试（批 T 任务 6.18，design D17 ②③；validateScanSubmission 逐规则在
// scan-submit-validate.test.ts）。断言面：
// - 合格提交（faux 工具调用全链路）：doc.scanSubmission 写入（round / submittedAt）→ dispatch 相位
//   派单、classifications 写回；
// - 不合格提交（execute 直调）：返回「提交被拒绝」+ 具体错误清单、doc 不写；
// - round 不符被拒：错误给出本轮值；修正后同轮重提成功（同轮可多次重提，design D17 出口自检闭环）。
// 隔离纪律：项目层条目 + 临时 cwd（真实引擎，不 mock）；全局层只读。
import { afterEach, afterAll, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./support/faux-chat";
import { executeAdd } from "../durable-ext/backlog-engine.js";
import { MAX_ACTIVE_DISPATCHES, RouterDoc } from "../durable-ext/router-doc";
import { submitScanResult } from "../durable-ext/router-submit";
import type { PiResult } from "../durable-ext/shared";
import { armRoute, awaitSleepingRound, context, openRouterHarness } from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

// 隔离纪律（同 router-close.test.ts 先例）：全局层目录由 backlog-engine.js（模块加载期）取 homedir()——
// vi.mock 把 homedir 指到临时目录，隔离真实 ~/.pi/agent/backlog 的 16 条挂账（否则提交校验的
// 「清单每条恰好分类一次」必拒）。vi.mock 自动提升、先于被测模块导入。
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const fs = await import("node:fs");
	const path = await import("node:path");
	const home = fs.mkdtempSync(path.join(actual.tmpdir(), "durable-submit-home-"));
	return { ...actual, homedir: () => home };
});

afterEach(cleanupTempDirs);

afterAll(async () => {
	// vi.mock 工厂建的临时 home 不在 temp-dir-testkit 登记内，经被 mock 的 homedir() 取回清理
	const { homedir } = await import("node:os");
	rmSync(homedir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** 经真实引擎挂一条项目层条目，返回文件名（提交校验的清单来源）。 */
function addEntry(cwd: string, what: string): string {
	const added = executeAdd(
		{ what, progress: "提交工具夹具条目：验证 submit_scan_result 的校验与写入链路。本条目属纯测试数据，仅由测试在临时目录创建并于用例结束后删除，无须任何人处理或跟进。", anchors: "tests/router-submit.test.ts 夹具", scope: "project" },
		cwd,
	) as PiResult;
	const fileName = (added.details as { fileName?: string }).fileName;
	if (fileName === undefined) throw new Error(`addEntry 失败：${JSON.stringify(added.content)}`);
	return fileName;
}

/** faux 路由：扫描输入回 submit_scan_result 工具调用，toolResult 回确认文本让 run 收口。 */
function toolRoute(args: Record<string, unknown>): FauxResponseStep {
	return (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("提交完成。");
		if (textOf(last as { role: string; content: unknown } | undefined)?.includes("轮扫描")) {
			return fauxAssistantMessage([fauxToolCall("submit_scan_result", args as never)], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage("收到。");
	};
}

/** execute 直调用的最小 api（snapshot / commit 走真 harness，真实 doc + 真实引擎）。 */
function fakeApi(opened: Awaited<ReturnType<typeof openRouterHarness>>): never {
	return {
		snapshot: (doc: never, ctx: never) => opened.harness.snapshot(doc, ctx),
		commit: (fn: never, ctx: never) => opened.harness.commit(fn, ctx),
		now: () => 1234567890,
		conversationId: opened.conversationId,
		env: undefined,
	} as never;
}

/** 工具返回的可见文本（output 数组拼接）。 */
function textOfResult(result: unknown): string {
	const output = (result as { output?: readonly { type: string; text?: string }[] }).output ?? [];
	return output.map((part) => part.text ?? "").join("");
}

describe("submit_scan_result 工具（批 T 6.18，design D17 ②③）", () => {
	it("合格提交（faux 全链路）→ doc.scanSubmission 写入（round / submittedAt）→ dispatch 相位派单、classifications 写回", async () => {
		const cwd = tempDir("durable-submit-ok-");
		const fileName = addEntry(cwd, "提交工具合格夹具条目");
		const opened = await openRouterHarness({ cwd });
		const round = (await opened.harness.snapshot(RouterDoc, context))?.round ?? 1;
		armRoute(opened, toolRoute({
			round,
			classifications: [{ file: fileName, category: "needs_dispatch", note: "无人认领" }],
			to_dispatch: [{ file: fileName, reason: "开工条件齐备", route: "quick_fix", triage_reason: "单文件可本地验证" }],
		}));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 提交落库：round 与本轮一致、submittedAt 有值
		expect(doc?.scanSubmission?.round).toBe(round);
		expect(typeof doc?.scanSubmission?.submittedAt).toBe("number");
		// dispatch 相位消费提交：classifications 写回 + 台账恰一条（名额剩余等 ok 文本在 execute 直调用例断言）
		expect(doc?.classifications[fileName]).toMatchObject({ category: "needs_dispatch", round });
		expect(Object.keys(doc?.dispatches ?? {})).toEqual([fileName]);
		await opened.harness.close(context);
	});

	it("不合格提交（execute 直调）→ 「提交被拒绝」+ 具体错误清单，doc 不写", async () => {
		const cwd = tempDir("durable-submit-reject-");
		const opened = await openRouterHarness({ cwd });
		const result = await submitScanResult.execute(
			{
				round: 1,
				classifications: [{ file: "不存在.md", category: "needs_dispatch", note: "瞎写的" }],
				to_dispatch: [{ file: "不存在.md", reason: "r", route: "change", triage_reason: "t" }],
			},
			fakeApi(opened),
			BACKGROUND_CONTEXT,
		);
		const text = textOfResult(result);
		expect(text).toContain("提交被拒绝");
		expect(text).toContain("classifications[0].file「不存在.md」不在本轮清单");
		// doc 不写：scanSubmission 缺席
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.scanSubmission).toBeUndefined();
		await opened.harness.close(context);
	});

	it("round 不符被拒：错误给出本轮值；修正后同轮重提成功，ok 文本含计数与剩余名额", async () => {
		const cwd = tempDir("durable-submit-round-");
		const fileName = addEntry(cwd, "提交工具轮次夹具条目");
		const opened = await openRouterHarness({ cwd });
		const round = (await opened.harness.snapshot(RouterDoc, context))?.round ?? 1;
		const args = {
			round: round + 5,
			classifications: [{ file: fileName, category: "needs_dispatch", note: "无人认领" }],
			to_dispatch: [{ file: fileName, reason: "开工条件齐备", route: "quick_fix", triage_reason: "单文件可本地验证" }],
		};
		const rejectText = textOfResult(await submitScanResult.execute(args, fakeApi(opened), BACKGROUND_CONTEXT));
		expect(rejectText).toContain("提交被拒绝");
		expect(rejectText).toContain(`round 必须等于本轮 ${round}`);
		// 修正 round 后重提：成功写入，ok 文本带分类数 / 派单数 / 剩余名额
		const okText = textOfResult(
			await submitScanResult.execute({ ...args, round }, fakeApi(opened), BACKGROUND_CONTEXT),
		);
		expect(okText).toContain(`已提交第 ${round} 轮扫描结论`);
		expect(okText).toContain("分类 1 条（needs_dispatch 1 条）");
		expect(okText).toContain(`剩余派单名额 ${MAX_ACTIVE_DISPATCHES}`);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.scanSubmission?.round).toBe(round);
		expect(doc?.scanSubmission?.classifications).toHaveLength(1);
		await opened.harness.close(context);
	});
});
