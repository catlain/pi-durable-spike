// validateScanSubmission 逐规则测试（批 T 任务 6.18，design D17 标准单源；纯函数，真实清单集）。
// 规则面（scan-contract.ts）：round 等于本轮；classifications 每项 file ∈ 清单且不重复、category 四选一、
// has_change 必带 change、note 非空 ≤500、清单每条恰好分类一次（缺失列前 10 + 总数）、in_progress 归
// in_flight；to_dispatch 每项 file ∈ needs_dispatch 且不重复、全覆盖一条不漏、route 二选一、
// reason / triage_reason 非空 ≤500、in_progress 不得出现；多条违反累积返回。
// 工具集成（execute 直调 + faux 全链路）见 router-submit.test.ts。
import { describe, expect, it } from "vitest";
import { validateScanSubmission } from "../durable-ext/scan-contract";
import { ctxOf, GOOD } from "./support/submit-fixtures";

describe("validateScanSubmission 逐规则（批 T 6.18，design D17 标准单源）", () => {
	it("合格提交 → ok，value 规整（change 仅 has_change 落、无值键不落）", () => {
		const verdict = validateScanSubmission(GOOD, ctxOf(["a.md", "b.md", "c.md"]));
		expect(verdict.ok).toBe(true);
		if (!verdict.ok) return;
		expect(verdict.value.round).toBe(1);
		expect(verdict.value.classifications[0]).toEqual({ file: "a.md", category: "resolved", note: "已由其他工作覆盖" });
		expect(verdict.value.classifications[1]).toEqual({ file: "b.md", category: "in_flight", note: "有会话正在推进" });
		expect(verdict.value.toDispatch[0]).toEqual({
			file: "c.md",
			reason: "开工条件齐备",
			route: "change",
			triageReason: "涉及多文件协调",
		});
	});

	it("round 不符 → 单条错误给出本轮值与收到值", () => {
		const verdict = validateScanSubmission({ ...GOOD, round: 2 }, ctxOf(["a.md", "b.md", "c.md"]));
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors).toEqual(["round 必须等于本轮 1，收到 2"]);
	});

	it("file 不在清单 / 重复分类 → 精确到序号", () => {
		const verdict = validateScanSubmission(
			{
				round: 1,
				classifications: [
					{ file: "x.md", category: "resolved", note: "不存在" },
					{ file: "c.md", category: "needs_dispatch", note: "甲" },
					{ file: "c.md", category: "needs_dispatch", note: "乙" },
				],
				to_dispatch: [{ file: "c.md", reason: "r", route: "change", triage_reason: "t" }],
			},
			ctxOf(["c.md"]),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors).toContain("classifications[0].file「x.md」不在本轮清单");
		expect(verdict.errors).toContain("classifications[2] 对「c.md」重复分类");
	});

	it("category 越界 / has_change 缺 change → 精确到序号", () => {
		const verdict = validateScanSubmission(
			{
				round: 1,
				classifications: [
					{ file: "a.md", category: "maybe", note: "拿不准" },
					{ file: "b.md", category: "has_change", note: "缺 change 名" },
				],
				to_dispatch: [],
			},
			ctxOf(["a.md", "b.md"]),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors.join("\n")).toContain(
			"classifications[0].category「\"maybe\"」不在 resolved | has_change | in_flight | needs_dispatch 之内",
		);
		expect(verdict.errors).toContain("classifications[1].change 缺失：category = has_change 时必须写对应的 change 名");
	});

	it("note 为空 / 超 500 字 → 精确到序号", () => {
		const verdict = validateScanSubmission(
			{
				round: 1,
				classifications: [
					{ file: "a.md", category: "resolved", note: "  " },
					{ file: "b.md", category: "resolved", note: "长".repeat(501) },
				],
				to_dispatch: [],
			},
			ctxOf(["a.md", "b.md"]),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors).toContain("classifications[0].note 缺失：必须写一句话判定理由");
		expect(verdict.errors).toContain("classifications[1].note 超过 500 字");
	});

	it("清单条目漏分类 → 错误含文件名与总数（前 10 + 共 N）", () => {
		const files = Array.from({ length: 12 }, (_, i) => `f${i}.md`);
		const verdict = validateScanSubmission(
			{ round: 1, classifications: [{ file: "f0.md", category: "resolved", note: "唯一分类" }], to_dispatch: [] },
			ctxOf(files),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		const missing = verdict.errors.find((message) => message.includes("未分类"));
		expect(missing).toBeDefined();
		expect(missing).toContain("共 11 条");
		expect(missing).toContain("f1.md");
		expect(missing).not.toContain("f11.md");
	});

	it("to_dispatch：非 needs_dispatch 项 / 重复项 / 漏 needs_dispatch 项 → 精确到序号", () => {
		const verdict = validateScanSubmission(
			{
				round: 1,
				classifications: [
					{ file: "a.md", category: "resolved", note: "已解决" },
					{ file: "c.md", category: "needs_dispatch", note: "甲" },
					{ file: "d.md", category: "needs_dispatch", note: "乙" },
				],
				to_dispatch: [
					{ file: "a.md", reason: "越界", route: "change", triage_reason: "t" },
					{ file: "c.md", reason: "首次", route: "change", triage_reason: "t" },
					{ file: "c.md", reason: "重复", route: "change", triage_reason: "t" },
				],
			},
			ctxOf(["a.md", "c.md", "d.md"]),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors).toContain("to_dispatch[0].file「a.md」不是 category = needs_dispatch 的条目");
		expect(verdict.errors).toContain("to_dispatch[2] 对「c.md」重复派单");
		expect(verdict.errors.join("\n")).toContain("未列入 to_dispatch（一条不漏）：d.md");
	});

	it("route 越界 / reason 缺失 / triage_reason 超 500 → 精确到序号", () => {
		const verdict = validateScanSubmission(
			{
				round: 1,
				classifications: [{ file: "c.md", category: "needs_dispatch", note: "甲" }],
				to_dispatch: [{ file: "c.md", route: "unknown", triage_reason: "t".repeat(501) }],
			},
			ctxOf(["c.md"]),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors.join("\n")).toContain("to_dispatch[0].route「\"unknown\"」不在 quick_fix | change 之内");
		expect(verdict.errors).toContain("to_dispatch[0].reason 缺失：必须写一句话派单理由");
		expect(verdict.errors).toContain("to_dispatch[0].triage_reason 超过 500 字");
	});

	it("in_progress 条目：归非 in_flight 报错、进 to_dispatch 报错（已有人承接不派）", () => {
		const verdict = validateScanSubmission(
			{
				round: 1,
				classifications: [
					{ file: "busy.md", category: "needs_dispatch", note: "误判" },
					{ file: "c.md", category: "needs_dispatch", note: "甲" },
				],
				to_dispatch: [
					{ file: "busy.md", reason: "不该派", route: "change", triage_reason: "t" },
					{ file: "c.md", reason: "该派", route: "change", triage_reason: "t" },
				],
			},
			ctxOf(["busy.md", "c.md"], ["busy.md"]),
		);
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors).toContain("classifications[0].file「busy.md」是 in_progress 条目（已有人承接），必须归 in_flight");
		expect(verdict.errors).toContain("to_dispatch[0].file「busy.md」是 in_progress 条目（已有人承接），不得派单");
	});

	it("多条违反累积返回（不首错即停）", () => {
		const verdict = validateScanSubmission({ round: 9, classifications: [], to_dispatch: [] }, ctxOf(["a.md"]));
		expect(verdict.ok).toBe(false);
		if (verdict.ok) return;
		expect(verdict.errors.length).toBeGreaterThanOrEqual(2);
	});
});
