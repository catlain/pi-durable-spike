// PR 审查接线集成测试（change durable-pr-review-gate 任务 4.3，批 D2——十类集成测试之前三类；真循环形态
// runReviewRound 单源：gate 相位真跑 reconcilePrStates → 写回 → 审查接线 → 复调 / 归档 / 收口）。
// 断言面：
// ① approve+绿自动合并：squash 合并（OID 锁）+ Warning comment + 删远端分支 + approve 痕迹随 merged 删键
//    （批 D2 对账写回清键）+ 台账登记 + 同轮复调归档（archive PR 被提出）+ 审查命令恰 1 条（复调递归
//    一次即止——第二轮审查因 review 痕迹幂等早退，design D8）；
// ② reject close+打回：close（Critical 全文）+ reject 痕迹 → 下轮对账 CLOSED → 既有打回重置接管；
// ③ 门禁红按拒绝处置：close 注明哪条红 + gate 摘要痕迹、不提交审查命令、不跑 diff。
// 隔离纪律：全链假面（pr-review-round 单源 + 生命周期状态机），绝不真实 gh / git / npm。
import { describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { awaitSleepingRound, dispatchOf, nextRound } from "./support/router-harness";
import { runReviewRound } from "./support/pr-review-round";
import { ARCHIVE_URL } from "./support/archive-gate-testkit";
import { ARCHIVE_APPROVE, REVIEW_APPROVE, REVIEW_REJECT } from "./support/ruling-fixtures";
import { context } from "./support/pr-reconcile-testkit";

const MERGE_OID = "a".repeat(40);

describe("PR 审查接线集成（批 D2 任务 4.3——approve / reject / 门禁红）", () => {
	it("① approve+绿：squash 合并 + Warning comment + 删远端分支 + 痕迹随 merged 删键 + 台账登记 + 同轮复调归档 + 审查命令恰 1 条", async () => {
		const { opened, isolation, lifecycle, actionCalls, mergeGitCalls, ledgerCalls, diffCalls } = await runReviewRound({
			ruling: REVIEW_APPROVE(1),
			archiveRuling: ARCHIVE_APPROVE(1),
			findings: { verdict: "approve", findings: [{ severity: "Warning", file: "x.md", line: "3", issue: "缺用例", evidence: "无对应测试" }] },
		});
		// squash 合并（head OID 锁）+ Warning 原文 comment + 删远端分支
		expect(actionCalls.some((c) => c.includes("pr merge") && c.includes("--squash") && c.includes(`--match-head-commit ${MERGE_OID}`))).toBe(true);
		expect(actionCalls.some((c) => c.includes("pr comment") && c.includes("缺用例"))).toBe(true);
		expect(mergeGitCalls.some((c) => c.includes("push origin --delete"))).toBe(true);
		expect(lifecycle.merged).toBe(true);
		// 复调对账把 PR 翻 merged（台账登记恰 1 次——登记失败会保持 open 不进处置）
		expect(ledgerCalls).toHaveLength(1);
		const record = await dispatchOf(opened, "c.md");
		const workPr = record?.prs?.[0];
		expect(workPr).toMatchObject({ state: "merged", mergedAt: "2027-01-02T10:00:00Z", mergeCommit: "c".repeat(40) });
		// 批 D2 对账写回删 review 键：merged 记录不带 review（strict JSON——键不存在）
		expect(workPr && "review" in workPr).toBe(false);
		// 同轮复调推进归档：work 全 merged → 归档流程提出 archive PR（archive phase 记录）
		expect(record?.prs?.some((pr) => pr.phase === "archive" && pr.url === ARCHIVE_URL)).toBe(true);
		expect(record?.status).toBe("awaiting_merge");
		// 复调递归一次即止（design D8）：审查命令只在第 2 轮提交 1 次，第 3 轮无（幂等早退）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:2", context)).toBeDefined();
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:3", context)).toBeUndefined();
		expect(diffCalls).toHaveLength(1); // diff 每待审 PR 一次
		await opened.harness.close(context);
		isolation.restore();
	});

	it("② reject：close（Critical 全文）+ reject 痕迹留 awaiting_merge；下轮对账 CLOSED → 既有打回重置接管", async () => {
		const { opened, isolation, lifecycle, actionCalls } = await runReviewRound({
			ruling: REVIEW_REJECT(1),
			findings: { verdict: "reject", findings: [{ severity: "Critical", file: "y.ts", line: "10", issue: "越界改动", evidence: "不在 boundary" }] },
		});
		// 第一轮：close + Critical 全文 comment、reject 痕迹（reportPath 持久路径）、不当轮打回
		expect(lifecycle.closed).toBe(true);
		expect(actionCalls.some((c) => c.includes("pr close") && c.includes("越界改动"))).toBe(true);
		const after1 = await dispatchOf(opened, "c.md");
		expect(after1?.prs?.[0]?.review).toMatchObject({ verdict: "reject" });
		expect(after1?.prs?.[0]?.review?.reportPath).toContain("pr-agent-33-");
		expect(after1?.status).toBe("awaiting_merge");
		// 第二轮：对账读 CLOSED → 既有打回重置（prs 清空、分派回 dispatched、note 留痕）
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		const final = await dispatchOf(opened, "c.md");
		expect(final).toMatchObject({ status: "dispatched" });
		expect(final?.prs).toBeUndefined();
		expect(final?.note).toContain("打回重置");
		await opened.harness.close(context);
		isolation.restore();
	});

	it("③ 门禁红按拒绝处置：close 注明哪条红 + gate 摘要痕迹；不提交审查命令、不跑 diff、不合", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const { opened, isolation, lifecycle, actionCalls, diffCalls, gateCalls } = await runReviewRound({
			gateOk: false,
			gateText: "doc_static_checks.py 失败（注入）：1 ERROR",
			ruling: REVIEW_APPROVE(1),
		});
		// 门禁红走程序侧处置：无审查相关 console 噪音（scan 相位的「无扫描结论」console 是既有行为，不在此断言面）
		expect(vi.mocked(consoleError).mock.calls.some(([line]) => String(line).includes("审查"))).toBe(false);
		expect(lifecycle.closed).toBe(true);
		expect(lifecycle.merged).toBe(false);
		expect(actionCalls.some((c) => c.includes("pr close") && c.includes("doc_static_checks"))).toBe(true);
		expect(actionCalls.some((c) => c.includes("pr merge"))).toBe(false);
		expect(diffCalls).toEqual([]); // 门禁红不进审查命令——diff 不落盘
		expect(gateCalls.length).toBeGreaterThan(0); // 门禁实跑发生过
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs?.[0]?.review).toMatchObject({ verdict: "reject" });
		expect(record?.prs?.[0]?.review?.gate).toContain("doc_static_checks");
		expect(record?.prs?.[0]?.review?.reportPath).toBeUndefined(); // 程序侧处置痕迹不带报告路径
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:2", context)).toBeUndefined();
		await opened.harness.close(context);
		isolation.restore();
	});
});
