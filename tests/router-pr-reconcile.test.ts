// PR 状态对账测试（change durable-router-pr-gate 批 E §4.1；design D7 / D13 / D6 审查 M1）。
// 断言面（任务书随批测试 ①–③ 对应）+ 冲突对账 4.2–4.5（change router-pr-conflict-reconcile）：
// ① 三态：OPEN 保持不动 / MERGED 记 mergedAt + mergeCommit 且触发台账登记（fetch origin + rev-parse
//    解析纯树 OID + register，断言登记接缝被调、入参 = mergeCommit 树 OID）/ CLOSED 未合并 → 打回
//    （prs[] 清空、旧记录以 note 留痕、理由投回 owner、分派回 dispatched）；
// ② gh 报错只留痕不改状态（分派仍 awaiting_merge、prs[] 不变、console.error 留痕；fetch / 台账零调用）；
// ③ 台账登记失败 → 留痕、PR 状态不推进（保持 open 下一轮重试，merged 但未登记不进后续处置）。
// 时序形态（对齐 dispatch-record-awaiting-merge.test.ts 先例）：第一轮入睡（awaitSleepingRound 2）→
// 预置 awaiting_merge 分派（owner / anchor 借 router 自身 id 占位）→ 覆盖注入定制假面 → nextRound →
// awaitSleepingRound 3 断言。隔离纪律：夹具默认注入假接缝（pr-reconcile-testkit 单源），绝不真实 gh /
// fetch / 台账。PrCheck 键与 closed 清理重试用例在 router-pr-reconcile-signals.test.ts（shepherd 200 行拆分）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { setLedgerRegistrar, setPrViewGh, setReconcileGit } from "../durable-ext/router-pr-seams";
import {
	awaitingMergeRecord,
	context,
	fakeLedgerRegistrar,
	fakePrViewGh,
	fakeReconcileGit,
	MERGED_AT,
	MERGE_COMMIT_OID,
	openRoundWithPreset,
	PR_URL,
	prRecord,
	restorePrReconcileFakes,
	REPO_ROOT,
	TREE_OID,
} from "./support/pr-reconcile-testkit";
import { restorePrReviewFakes } from "./support/pr-review-testkit";
import { awaitSleepingRound, dispatchOf, nextRound, openRouterHarness, type RouterOpened } from "./support/router-harness";

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
	restorePrReviewFakes();
});

/** 已审痕迹的 open PR 夹具（批 D2 无扰三形态之一：prs 已带 review 痕迹 → 审查接线幂等早退、本文件断言纯对账面）。 */
function reviewedPr(overrides: Partial<import("../durable-ext/dispatch-record").PrRecord> = {}): import("../durable-ext/dispatch-record").PrRecord {
	return prRecord({ review: { verdict: "manual", gate: "（夹具预置已审痕迹）", at: 1 }, ...overrides });
}

describe("PR 状态对账 reconcilePrStates（durable-router-orchestration「PR 门禁」状态对账 Scenario）", () => {
	it("① OPEN 保持不动（已审痕迹 PR）：gh pr view 被调（args 含 url 与 --json state,mergedAt,mergeCommit,mergeable）、分派与 prs 不变、fetch / 台账零调用", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ghCalls: string[] = [];
		const gitCalls: string[] = [];
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ calls: ghCalls, state: "OPEN" }));
		setReconcileGit(fakeReconcileGit({ calls: gitCalls }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
		// 夹具带已审痕迹（批 D2）：无痕迹的 open 待审 PR 会触发审查相位（router-pr-review-flow.test.ts 覆盖），
		// 本用例断言对账面——痕迹形态下审查早退、断言零扰
		await openRoundWithPreset(opened, awaitingMergeRecord([reviewedPr()]));
		// 对账查询带全 JSON 字段与 url（design D7 口径；mergeable 为 change router-pr-conflict-reconcile 新增）
		expect(ghCalls).toContainEqual(`pr view ${PR_URL} --json state,mergedAt,mergeCommit,mergeable`);
		// OPEN：分派保持 awaiting_merge、prs 原样；fetch / 台账零调用
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([reviewedPr()]);
		expect(gitCalls).toEqual([]);
		expect(ledgerCalls).toEqual([]);
		await opened.harness.close(context);
	});

	it("① MERGED：fetch origin + rev-parse 解析树 OID + 台账登记（入参 = 树 OID 与 repoRoot）→ prs 推进 merged；分派保持 awaiting_merge（收口归批 F/G，本批不接）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const gitCalls: string[] = [];
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ state: "MERGED", mergedAt: MERGED_AT, mergeCommitOid: MERGE_COMMIT_OID }));
		setReconcileGit(fakeReconcileGit({ calls: gitCalls, treeOid: TREE_OID }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		// 登记链：fetch origin（在 PR 的 repoRoot）→ rev-parse <mergeCommit>^{tree} → register（入参 = 纯树 OID）
		expect(gitCalls).toContainEqual("fetch origin");
		expect(gitCalls).toContainEqual(`rev-parse ${MERGE_COMMIT_OID}^{tree}`);
		expect(ledgerCalls).toEqual([{ treeOid: TREE_OID, repoRoot: REPO_ROOT }]);
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs).toEqual([{ ...prRecord(), state: "merged", mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID }]);
		// 全部 PR merged 停在「状态已更新 + 台账已登记」：归档 / 收口处置由批 F §5 / 批 G §6 接续
		expect(record?.status).toBe("awaiting_merge");
		await opened.harness.close(context);
	});

	it("② gh 报错只留痕不改状态：分派仍 awaiting_merge、prs 原样、console.error 留痕；fetch / 台账零调用、下一轮重试", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const gitCalls: string[] = [];
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ error: "gh: Could not resolve to a PullRequest (network error)（注入）" }));
		setReconcileGit(fakeReconcileGit({ calls: gitCalls }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		// 夹具带已审痕迹（同 ①）：gh 报错场景断言纯对账留痕，审查接线幂等早退零扰
		await openRoundWithPreset(opened, awaitingMergeRecord([reviewedPr()]));
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([reviewedPr()]);
		expect(consoleError).toHaveBeenCalled();
		expect(vi.mocked(consoleError).mock.calls.some(([line]) => String(line).includes("PR 状态对账未完成"))).toBe(true);
		expect(gitCalls).toEqual([]);
		expect(ledgerCalls).toEqual([]);
		await opened.harness.close(context);
	});

	it("③ 台账登记失败：PR 保持 open（merged 但未登记不进后续处置）+ 留痕；下一轮重试登记成功后推进 merged", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ state: "MERGED", mergedAt: MERGED_AT, mergeCommitOid: MERGE_COMMIT_OID }));
		setReconcileGit(fakeReconcileGit({ treeOid: TREE_OID }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls, ok: false, text: "guard: 台账登记失败（注入）" }));
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		// 登记失败：PR 状态不推进（保持 open）、fetch / rev-parse / 台账各被调一次、留痕
		expect(ledgerCalls).toEqual([{ treeOid: TREE_OID, repoRoot: REPO_ROOT }]);
		expect((await dispatchOf(opened, "c.md"))?.prs).toEqual([prRecord()]);
		expect(consoleError).toHaveBeenCalled();
		// 下一轮：注入成功面 → 重试登记成功 → prs 推进 merged
		const retryCalls: { treeOid: string; repoRoot: string }[] = [];
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: retryCalls }));
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		expect(retryCalls).toEqual([{ treeOid: TREE_OID, repoRoot: REPO_ROOT }]);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([{ ...prRecord(), state: "merged", mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID }]);
		await opened.harness.close(context);
	});

	it("① CLOSED 未合并：打回重置——prs 清空、note 留痕旧 PR 摘要、分派回 dispatched、理由投回 owner（requestId router:pr-closed:<file>:<seq>:<round>）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ state: "CLOSED" }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "dispatched", reportSeq: 1 });
		expect(record?.prs).toBeUndefined();
		expect(record?.note).toContain("打回重置");
		expect(record?.note).toContain(PR_URL);
		// 理由投回 owner（先投递后 commit；requestId 带轮次）：submission 落库可查
		const submission = await opened.storage.submissionByRequest(opened.conversationId, "router:pr-closed:c.md:1:2", context);
		expect(submission).toBeDefined();
		expect(ledgerCalls).toEqual([]); // CLOSED 不触发台账登记
		await opened.harness.close(context);
	});
});
