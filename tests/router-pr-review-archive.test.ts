// PR 审查接线集成测试·归档 PR 与合并失败重审（批 D2 任务 4.3 十类集成第七～九类；真循环形态 runReviewRound
// 单源——归档 PR（phase archive）是审查对象（含 archive phase，review R1 B1 裁定）；合并执行失败按 design
// D8 取 (a)：清 ruling 不写 approve 痕迹，下轮判「无 review 痕迹」重走完整审查）。
// 断言面：
// ⑦ 归档 PR 纯文档自动合并：审查 approve → squash 合并 → 复调翻 merged → 收口（status closed + worktrees 清理）；
// ⑧ 归档 PR 含 adr 留人：files 剥簇根前缀命中 docs/agent/adr/ → review.manual 留痕、不跑门禁不合不进命令；
// ⑨ 合并失败下轮重审：approve 后 merge 抛错 → 清 ruling + note 留痕 + 无 approve 痕迹 → 下轮重走（审查命令
//    两条 requestId 带 round 2/3）→ 第二次合并成功 → 复调翻 merged。
// 隔离纪律同 router-pr-review-flow.test.ts（全链假面 + 报告目录注入）。
import { describe, expect, it } from "vitest";
import { dispatchOf } from "./support/router-harness";
import { archiveOpenPr, mergedWorkPr, runReviewRound } from "./support/pr-review-round";
import { REVIEW_APPROVE } from "./support/ruling-fixtures";
import { context } from "./support/pr-reconcile-testkit";

describe("PR 审查接线集成·归档 PR 与合并失败重审（批 D2 任务 4.3）", () => {
	it("⑦ 归档 PR 纯文档自动合并：approve → squash 合并 → 复调翻 merged → 收口 closed + worktrees 清理", async () => {
		const { opened, isolation, lifecycle, actionCalls, ledgerCalls } = await runReviewRound({
			prs: [mergedWorkPr(), archiveOpenPr()],
			ruling: REVIEW_APPROVE(1),
			findings: { verdict: "approve", findings: [] },
		});
		expect(lifecycle.merged).toBe(true);
		expect(actionCalls.some((c) => c.includes("pr merge") && c.includes("--squash") && c.includes("--match-head-commit"))).toBe(true);
		// 复调对账把归档 PR 翻 merged（台账登记恰 1 次——work PR 预置即 merged 不再对账）
		expect(ledgerCalls).toHaveLength(1);
		const record = await dispatchOf(opened, "c.md");
		const archivePr = record?.prs?.find((pr) => pr.phase === "archive");
		expect(archivePr).toMatchObject({ state: "merged", mergedAt: "2027-01-02T10:00:00Z" });
		expect(archivePr && "review" in archivePr).toBe(false); // merged 删 review 键
		// 收口：archive PR merged → change route 收口（status closed）+ 同轮清理
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.worktrees).toBeUndefined();
		await opened.harness.close(context);
		isolation.restore();
	});

	it("⑧ 归档 PR 含 adr 留人：manual 痕迹（adr 前缀）、不跑门禁不合不进命令、归档流程早退保持 awaiting_merge", async () => {
		const { opened, isolation, lifecycle, actionCalls, gateCalls, diffCalls } = await runReviewRound({
			prs: [mergedWorkPr(), archiveOpenPr()],
			viewFiles: ["git/github.com/catlain/docs/agent/adr/0145-merge-authority-to-human-no-default-branch-protection.md"],
			ruling: REVIEW_APPROVE(1),
		});
		expect(lifecycle.merged).toBe(false);
		expect(gateCalls).toEqual([]);
		expect(diffCalls).toEqual([]);
		expect(actionCalls).toEqual([]);
		const record = await dispatchOf(opened, "c.md");
		const archivePr = record?.prs?.find((pr) => pr.phase === "archive");
		expect(archivePr?.review).toMatchObject({ verdict: "manual" });
		expect(archivePr?.review?.gate).toContain("保护路径");
		expect(record).toMatchObject({ status: "awaiting_merge" }); // 人合并后经 POST /api/pr-check 唤醒收口
		await opened.harness.close(context);
		isolation.restore();
	});

	it("⑨ 合并失败下轮重审：首跳 merge 抛错 → 清 ruling + note 留痕 + 无 approve 痕迹；下轮重走完整审查后合并成功", async () => {
		const { opened, isolation, lifecycle, actionCalls } = await runReviewRound({
			ruling: REVIEW_APPROVE(1),
			findings: { verdict: "approve", findings: [] },
			mergeError: "gh: HTTP 502（注入）",
			mergeFailTimes: 1,
			rounds: 2,
		});
		// 两轮各一次审查命令（requestId 带 round 2/3——重试是新一次 run 不被去重）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:2", context)).toBeDefined();
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:3", context)).toBeDefined();
		expect(lifecycle.merged).toBe(true); // 第二次合并成功
		expect(actionCalls.filter((c) => c.includes("pr merge"))).toHaveLength(2);
		const record = await dispatchOf(opened, "c.md");
		const pr = record?.prs?.[0];
		expect(pr).toMatchObject({ state: "merged", mergedAt: "2027-01-02T10:00:00Z" });
		expect(pr && "review" in pr).toBe(false);
		expect(record?.ruling).toBeUndefined();
		await opened.harness.close(context);
		isolation.restore();
	});
});
