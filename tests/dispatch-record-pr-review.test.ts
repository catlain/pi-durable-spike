// PrRecord.review 审查痕迹与 RouterDoc.autoMerge 开关（change durable-pr-review-gate 任务 1.1，design D3 / D6）。
// 断言面：
// - 类型级：PrRecord 接受 review 三种 verdict 形态（approve 带 gate / reportPath / at、reject、manual）——
//   strict JSON 条件展开由写侧保证，类型面只核字段可用与形态；
// - RouterDoc.autoMerge 可写读；缺省（键缺失）读 undefined，读取口径 `!== false` = 开（design D6 缺省开）。
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite（同 dispatch-record-awaiting-merge 先例）。
import { describe, expect, it } from "vitest";
import type { PrRecord } from "../durable-ext/dispatch-record";
import { RouterDoc } from "../durable-ext/router-doc";
import { context, openRouterHarness } from "./support/router-harness";

describe("PrRecord.review 与 RouterDoc.autoMerge（durable-pr-review-gate 任务 1.1，design D3 / D6）", () => {
	it("类型级：PrRecord 接受 review 三种 verdict 形态（approve / reject / manual）", () => {
		const approved: PrRecord = {
			repo: "pi-backlog",
			repoRoot: "/r",
			branch: "workbench/20270101-aa-pi-backlog",
			phase: "work",
			state: "open",
			review: { verdict: "approve", reportPath: "/home/u/.pi/durable/pr-reviews/pr-pi-backlog-7-20270102090000.md", at: 1000 },
		};
		const rejected: PrRecord = {
			repo: "agent",
			repoRoot: "/a",
			branch: "workbench/20270101-aa-agent",
			phase: "work",
			state: "open",
			review: { verdict: "reject", gate: "typecheck 失败：TS2322 …", reportPath: "/home/u/.pi/durable/pr-reviews/pr-agent-8-20270102090500.md", at: 2000 },
		};
		const manual: PrRecord = {
			repo: "agent",
			repoRoot: "/a",
			branch: "workbench/20270101-aa-agent",
			phase: "work",
			state: "open",
			review: { verdict: "manual", at: 3000 },
		};
		expect(approved.review).toMatchObject({ verdict: "approve", at: 1000 });
		expect(rejected.review).toMatchObject({ verdict: "reject", gate: expect.stringContaining("typecheck") });
		expect(manual.review).toMatchObject({ verdict: "manual" });
		expect(manual.review?.gate).toBeUndefined();
		expect(manual.review?.reportPath).toBeUndefined();
	});

	it("RouterDoc.autoMerge 可写读；缺省（键缺失）读 undefined、`!== false` 口径 = 开", async () => {
		const opened = await openRouterHarness({ autoStart: false });
		// 未写入：键缺失 = undefined，读取口径 !== false 判开（design D6 缺省开）
		const before = await opened.harness.snapshot(RouterDoc, context);
		expect(before?.autoMerge).toBeUndefined();
		expect(before?.autoMerge !== false).toBe(true);
		await opened.harness.commit(async (tx) => {
			(await tx.doc(RouterDoc)).autoMerge = false;
		}, context);
		const after = await opened.harness.snapshot(RouterDoc, context);
		expect(after?.autoMerge).toBe(false);
		expect(after?.autoMerge !== false).toBe(false);
		await opened.harness.close(context);
	});
});
