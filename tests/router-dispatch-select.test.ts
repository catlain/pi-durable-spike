// router 派单选择测试（change durable-router-owner-worker 任务 3.9，design D11 修订：派哪条由 router 判断）。
// 取代批 L / L-fix / 任务 3.8 的「程序按扫描顺序 / 老条目优先」排序测试（router-dispatch-order*.test.ts 已删）。
// 批 T 任务 6.18（design D17）：结论载体改为 doc.scanSubmission——测试以「已提交」形态注入（越界 / 重复 /
// 未列入的 to_dispatch 直写 submission，断言 dispatch 相位的防御纵深守卫仍生效；提交时点的整份校验
// 见 router-submit.test.ts）。
// 断言面对齐 specs/durable-router-orchestration「活跃分派数量有上限，派哪条由 router 判断」：
// - 「取用顺序 = to_dispatch」：与分类结论的书写顺序、条目新老无关（SHALL NOT 按时间或其他键自行排序）；
// - 「程序不排序只校验」：重复项只取一次、非本轮 needs_dispatch 的项不派、名额被队首占用后其余不派；
// - 「程序不替 router 补位」：needs_dispatch 未列入 to_dispatch 的不派。
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { transcriptText } from "./support/owner-harness";
import { type ScanSubmissionPayload } from "./support/scan-fixtures";
import { armRoute, awaitSleepingRound, context, openRouterHarness, routerRoute } from "./support/router-harness";

// 本文件断言「上限 1」场景（只取队首 / 名额被队首占用后其余不派）；默认常量调为 2 后用 vi.mock 钉住 1。
vi.mock("../durable-ext/router-doc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-doc")>();
	return { ...actual, MAX_ACTIVE_DISPATCHES: 1 };
});

/** 提交形态夹具：files 全判 needs_dispatch，to_dispatch 按 order 排列（「最该派 → 最不该派」）。 */
function submissionOf(files: readonly string[], order: readonly string[]): ScanSubmissionPayload {
	return {
		classifications: files.map((file) => ({ file, category: "needs_dispatch" as const, note: "无人认领" })),
		toDispatch: order.map((file) => ({
			file,
			reason: "开工条件齐备",
			route: "change" as const,
			triageReason: "涉及跨文件协调",
		})),
	};
}

/** 越界项 + 重复项夹具：a 已解决却被列入、c 重复列入。 */
const OUT_OF_SCOPE_AND_DUPLICATE: ScanSubmissionPayload = {
	classifications: [
		{ file: "a.md", category: "resolved", note: "已由其他工作覆盖" },
		{ file: "b.md", category: "needs_dispatch", note: "无人认领乙" },
		{ file: "c.md", category: "needs_dispatch", note: "无人认领丙" },
	],
	toDispatch: [
		{ file: "a.md", reason: "越界项", route: "change", triageReason: "跨模块" },
		{ file: "c.md", reason: "最该派", route: "change", triageReason: "跨模块" },
		{ file: "c.md", reason: "重复项", route: "change", triageReason: "跨模块" },
		{ file: "b.md", reason: "次之", route: "change", triageReason: "跨模块" },
	],
};

describe("router 派单选择（durable-router-orchestration「活跃分派数量有上限，派哪条由 router 判断」）", () => {
	it("取用顺序 = to_dispatch：分类结论按 a / b / c 书写、to_dispatch 为 c → b → a，上限 1 → 只派 c.md", async () => {
		const opened = await openRouterHarness({
			scanSubmission: { round: 1, submittedAt: 0, ...submissionOf(["a.md", "b.md", "c.md"], ["c.md", "b.md", "a.md"]) },
		});
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 三条结论都写回；取 to_dispatch 队首 c.md（不是分类顺序首条 a.md，程序不另行排序）
		expect(Object.keys(doc?.classifications ?? {}).sort()).toEqual(["a.md", "b.md", "c.md"]);
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["c.md"]);
		expect(doc?.dispatches["c.md"]).toMatchObject({ status: "dispatched", round: 1 });
		const ownerText = await transcriptText(opened.harness, doc!.dispatches["c.md"].ownerConversationId);
		expect(ownerText).toContain("【派单 · 第 1 轮】请处理 backlog 条目 c.md。");
		expect(ownerText).toContain("router 派单理由：开工条件齐备");
		await opened.harness.close(context);
	});

	it("程序只校验不排序：越界项（a 非 needs_dispatch）不派、重复项只取一次、名额被队首 c.md 占用后 b.md 不派", async () => {
		const opened = await openRouterHarness({
			scanSubmission: { round: 1, submittedAt: 0, ...OUT_OF_SCOPE_AND_DUPLICATE },
		});
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["c.md"]);
		expect(doc?.dispatches["a.md"]).toBeUndefined();
		expect(doc?.dispatches["b.md"]).toBeUndefined();
		await opened.harness.close(context);
	});

	it("程序不替 router 补位：b.md 判 needs_dispatch 但未列入 to_dispatch → 不派", async () => {
		const opened = await openRouterHarness({
			scanSubmission: { round: 1, submittedAt: 0, ...submissionOf(["a.md", "b.md"], ["a.md"]) },
		});
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["a.md"]);
		expect(doc?.classifications["b.md"]).toMatchObject({ category: "needs_dispatch", round: 1 });
		await opened.harness.close(context);
	});
});
