// PR 审查接线集成测试·留人与关闭分支（批 D2 任务 4.3 十类集成之后三类；真循环形态 runReviewRound 单源）。
// 断言面：
// ④ 涉 git-guard 留人：外层仓 PR files 带簇根前缀的 scripts/git-guard/ 路径 → 程序标记 review.manual、
//    不跑门禁不进审查不合；下轮幂等（痕迹在 → 无第二次审查命令）；
// ⑤ autoMerge 关不审：doc.autoMerge=false → 无处置无命令、PR 保持 open 无痕迹（回到人工审合现状）；
// ⑥ CONFLICTING 不进审查：对账标 conflict: true + owner 告知（既有对账行为）、无审查命令无 merge。
// 隔离纪律同 router-pr-review-flow.test.ts（全链假面 + 报告目录注入）。
import { describe, expect, it } from "vitest";
import { dispatchOf } from "./support/router-harness";
import { runReviewRound } from "./support/pr-review-round";
import { REVIEW_APPROVE } from "./support/ruling-fixtures";
import { context } from "./support/pr-reconcile-testkit";

describe("PR 审查接线集成·留人与关闭分支（批 D2 任务 4.3）", () => {
	it("④ 涉 git-guard 留人：manual 痕迹（带簇根前缀路径剥前缀判定）、不跑门禁不合不进命令；下轮幂等", async () => {
		const { opened, isolation, lifecycle, actionCalls, gateCalls, diffCalls } = await runReviewRound({
			viewFiles: ["git/github.com/catlain/scripts/git-guard/git_commit_guard.py"],
			ruling: REVIEW_APPROVE(1),
			rounds: 2,
		});
		expect(lifecycle.merged).toBe(false);
		expect(lifecycle.closed).toBe(false); // 留人不关闭——人合并
		expect(gateCalls).toEqual([]); // 保护路径不跑门禁
		expect(diffCalls).toEqual([]); // 不进审查命令——diff 不落盘
		expect(actionCalls).toEqual([]); // 不合不关
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs?.[0]?.review).toMatchObject({ verdict: "manual" });
		expect(record?.prs?.[0]?.review?.gate).toContain("保护路径");
		expect(record?.status).toBe("awaiting_merge");
		// 幂等：痕迹在 → 下轮无第二次审查命令（requestId 带 round 3 查无）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:2", context)).toBeUndefined();
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:3", context)).toBeUndefined();
		await opened.harness.close(context);
		isolation.restore();
	});

	it("⑤ autoMerge 关不审：无处置无命令、PR 保持 open 无痕迹、分派 awaiting_merge（人工审合现状）", async () => {
		const { opened, isolation, lifecycle, actionCalls, gateCalls, diffCalls } = await runReviewRound({
			autoMerge: false,
			ruling: REVIEW_APPROVE(1),
		});
		expect(lifecycle.merged).toBe(false);
		expect(lifecycle.closed).toBe(false);
		expect(gateCalls).toEqual([]); // 审查相位不触发——门禁不跑
		expect(diffCalls).toEqual([]);
		expect(actionCalls).toEqual([]);
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs?.[0]?.review).toBeUndefined();
		expect(record?.prs?.[0]?.state).toBe("open");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:2", context)).toBeUndefined();
		await opened.harness.close(context);
		isolation.restore();
	});

	it("⑥ CONFLICTING 不进审查：对账标 conflict: true + owner 告知（既有对账行为）；无审查命令无 merge", async () => {
		const { opened, isolation, lifecycle, actionCalls, gateCalls, diffCalls } = await runReviewRound({
			mergeable: "CONFLICTING",
			ruling: REVIEW_APPROVE(1),
		});
		expect(lifecycle.merged).toBe(false);
		expect(gateCalls).toEqual([]); // 冲突 PR 不进审查——门禁不跑
		expect(diffCalls).toEqual([]);
		expect(actionCalls).toEqual([]);
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs?.[0]).toMatchObject({ state: "open", conflict: true });
		expect(record?.prs?.[0]?.review).toBeUndefined(); // 无审查痕迹
		expect(record).toMatchObject({ status: "awaiting_merge" });
		// owner 告知（既有对账行为）发生；审查命令未提交
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context)).toBeDefined();
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-review:c.md:1:2", context)).toBeUndefined();
		await opened.harness.close(context);
		isolation.restore();
	});
});
