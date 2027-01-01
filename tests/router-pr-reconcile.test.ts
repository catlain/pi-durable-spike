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
	presetDispatch,
	PR_URL,
	PR_URL_2,
	prRecord,
	prRecord2,
	restorePrReconcileFakes,
	REPO_ROOT,
	TREE_OID,
} from "./support/pr-reconcile-testkit";
import { awaitSleepingRound, dispatchOf, nextRound, openRouterHarness, armRoute, routerRoute, runRoundsUntil, type RouterOpened } from "./support/router-harness";
import { CLASSIFICATIONS_JSON } from "./support/owner-harness";

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
});

describe("PR 状态对账 reconcilePrStates（durable-router-orchestration「PR 门禁」状态对账 Scenario）", () => {
	it("① OPEN 保持不动：gh pr view 被调（args 含 url 与 --json state,mergedAt,mergeCommit,mergeable）、分派与 prs 不变、fetch / 台账零调用", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ghCalls: string[] = [];
		const gitCalls: string[] = [];
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ calls: ghCalls, state: "OPEN" }));
		setReconcileGit(fakeReconcileGit({ calls: gitCalls }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		// 对账查询带全 JSON 字段与 url（design D7 口径；mergeable 为 change router-pr-conflict-reconcile 新增）
		expect(ghCalls).toContainEqual(`pr view ${PR_URL} --json state,mergedAt,mergeCommit,mergeable`);
		// OPEN：分派保持 awaiting_merge、prs 原样；fetch / 台账零调用
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([prRecord()]);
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
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([prRecord()]);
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

// 冲突对账用例（change router-pr-conflict-reconcile §4 任务 4.2–4.5）：形态同上方三态用例（openRoundWithPreset
// 预置 awaiting_merge → 下一轮 gate 对账），冲突只留痕 + 告知、不改任何状态。
describe("PR 冲突对账（change router-pr-conflict-reconcile：mergeable CONFLICTING 留痕 + 告知）", () => {
	it("4.2 OPEN + CONFLICTING → 分派仍 awaiting_merge、PR 仍 open、prs[] 带 conflict: true、owner 收到 router:pr-conflict:c.md:1:2 告知；fetch / 台账零调用", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const gitCalls: string[] = [];
		const ledgerCalls: { treeOid: string; repoRoot: string }[] = [];
		setPrViewGh(fakePrViewGh({ state: "OPEN", mergeable: "CONFLICTING" }));
		setReconcileGit(fakeReconcileGit({ calls: gitCalls }));
		setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		// 冲突不改任何状态：分派仍 awaiting_merge、PR 仍 open、prs[] 带 conflict: true 留痕
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([{ ...prRecord(), conflict: true }]);
		// 告知投回 owner（先投递后 commit；requestId 带轮次）：submission 落库可查
		const submission = await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context);
		expect(submission).toBeDefined();
		// 冲突不触发任何处置：fetch / 台账零调用
		expect(gitCalls).toEqual([]);
		expect(ledgerCalls).toEqual([]);
		await opened.harness.close(context);
	});

	it("4.3 告知只投一次：第二轮仍 CONFLICTING 且冲突集合未变 → 无新的 submit 记录（各轮次 requestId 查无记录）", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN", mergeable: "CONFLICTING" }));
		setReconcileGit(fakeReconcileGit());
		setLedgerRegistrar(fakeLedgerRegistrar());
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		// 第 2 轮已投一次（对照：该 requestId 有记录）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context)).toBeDefined();
		// 第 3 轮仍 CONFLICTING、冲突集合未变 → 不再投递（第 3 轮 requestId 查无记录）
		// 周期轮转走 scan（需模型应答分类结论）：接默认路由 + 条件驱动等对账跑过一轮（gh 再被调）
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await nextRound(opened.harness, opened.taskId);
		const ghCalls: string[] = [];
		setPrViewGh(fakePrViewGh({ calls: ghCalls, state: "OPEN", mergeable: "CONFLICTING" }));
		await runRoundsUntil(opened.harness, opened.taskId, () => ghCalls.length >= 1);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:3", context)).toBeUndefined();
		// 留痕不丢：仍带 conflict: true、分派仍 awaiting_merge
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs).toEqual([{ ...prRecord(), conflict: true }]);
		await opened.harness.close(context);
	});

	it("4.4 冲突集合变化后重新告知：已标 conflict 的 PR 转 MERGEABLE → 键被清且投一次；另一张新变 CONFLICTING → 再投一次", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setPrViewGh(fakePrViewGh({ state: "OPEN", mergeable: "CONFLICTING" }));
		setReconcileGit(fakeReconcileGit());
		setLedgerRegistrar(fakeLedgerRegistrar());
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord(), prRecord2()]));
		// 第 2 轮：两张 open PR 均 CONFLICTING → 投一次（集合变化）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context)).toBeDefined();
		expect((await dispatchOf(opened, "c.md"))?.prs).toEqual([
			{ ...prRecord(), conflict: true },
			{ ...prRecord2(), conflict: true },
		]);
		// 第 3 轮：PR#1 转 MERGEABLE（不再冲突）、PR#2 仍 CONFLICTING → 集合变化（PR#1 的键被清）→ 投一次
		const round3Calls: string[] = [];
		setPrViewGh(async (args) => {
			round3Calls.push(args.join(" "));
			const mergeable = args[2] === PR_URL ? "MERGEABLE" : "CONFLICTING";
			return { stdout: JSON.stringify({ state: "OPEN", mergeable }), stderr: "" };
		});
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await nextRound(opened.harness, opened.taskId);
		// 条件驱动：两张 open PR 各被对账一次即轮转结束
		await runRoundsUntil(opened.harness, opened.taskId, () => round3Calls.length >= 2);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:3", context)).toBeDefined();
		const after3 = await dispatchOf(opened, "c.md");
		expect(after3?.prs).toEqual([prRecord(), { ...prRecord2(), conflict: true }]);
		// 第 4 轮：PR#2 也转 MERGEABLE → 集合变化（清键），但无新冲突 → 不投告知
		const round4Calls: string[] = [];
		setPrViewGh(fakePrViewGh({ calls: round4Calls, state: "OPEN", mergeable: "MERGEABLE" }));
		await nextRound(opened.harness, opened.taskId);
		await runRoundsUntil(opened.harness, opened.taskId, () => round4Calls.length >= 2);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:4", context)).toBeUndefined();
		const after4 = await dispatchOf(opened, "c.md");
		expect(after4?.prs).toEqual([prRecord(), prRecord2()]);
		await opened.harness.close(context);
	});

	it("4.5 mergeable: UNKNOWN 与字段缺失 → 按非冲突处理：无留痕、无告知", async () => {
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 第 2 轮：UNKNOWN（GitHub 异步计算瞬时态）→ 非冲突
		setPrViewGh(fakePrViewGh({ state: "OPEN", mergeable: "UNKNOWN" }));
		setReconcileGit(fakeReconcileGit());
		setLedgerRegistrar(fakeLedgerRegistrar());
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord(), prRecord2()]));
		const after2 = await dispatchOf(opened, "c.md");
		expect(after2).toMatchObject({ status: "awaiting_merge" });
		expect(after2?.prs).toEqual([prRecord(), prRecord2()]); // 无 conflict 键留痕
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context)).toBeUndefined();
		// 第 3 轮：mergeable 字段缺失（缺省不写）→ 同样按非冲突
		const round3Calls: string[] = [];
		setPrViewGh(fakePrViewGh({ calls: round3Calls, state: "OPEN" }));
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await nextRound(opened.harness, opened.taskId);
		await runRoundsUntil(opened.harness, opened.taskId, () => round3Calls.length >= 2);
		const after3 = await dispatchOf(opened, "c.md");
		expect(after3?.prs).toEqual([prRecord(), prRecord2()]);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:3", context)).toBeUndefined();
		await opened.harness.close(context);
	});
});
