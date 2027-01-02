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
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { runGatePhase } from "../durable-ext/router-gate";
import { setLedgerRegistrar, setPrViewGh, setPrWorktreeRemover, setReconcileGit } from "../durable-ext/router-pr-seams";
import {
	awaitingMergeRecord,
	context,
	fakeLedgerRegistrar,
	fakePrViewGh,
	fakePrWorktreeRemover,
	fakeReconcileGit,
	MERGED_AT,
	MERGE_COMMIT_OID,
	openRoundWithPreset,
	presetDispatch,
	PR_URL,
	prRecord,
	restorePrReconcileFakes,
	REPO_ROOT,
	TREE_OID,
} from "./support/pr-reconcile-testkit";
import { restorePrReviewFakes } from "./support/pr-review-testkit";
import { awaitSleepingRound, dispatchOf, nextRound, openRouterHarness, type RouterOpened } from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
	restorePrReviewFakes();
	cleanupTempDirs();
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

/** 项目层条目夹具（`{cwd}/.pi/backlog/<file>`）：状态行由 pi-backlog 引擎的 parseEntry 读「- 状态: …」字段行（非 front-matter）。 */
const entryDoc = (status: string): string => `# 对账测试夹具条目\n\n- 状态: ${status}\n- 创建: 2027-01-02 10:00:00\n- 更新: 2027-01-02 10:00:00\n\n## 要做什么\n\n对账前置测试夹具（无需任何人处理）。\n`;

/** 在临时 cwd 的项目层写一条条目（不跑引擎；readEntryStatus 只读文件名 + 状态字段）。 */
const seedBacklogEntry = (cwd: string, file: string, status: string): void => {
	mkdirSync(join(cwd, ".pi", "backlog"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "backlog", file), entryDoc(status), "utf-8");
};

describe("对账前置：条目已 closed → 按已由他方清偿收口（change fix-router-reconcile-doc-close-gaps 4.1–4.4）", () => {
	it("4.1 在途四态中任一（dispatched）+ 条目已 closed → 分派置 closed、closeNote 含「已由他方清偿」、gh pr view 零调用、无 owner 通知（router:pr-closed 查无 submission）、同轮清理被调", async () => {
		const cwd = tempDir("durable-reconcile-closed-41-");
		seedBacklogEntry(cwd, "c.md", "closed");
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 构造在途「dispatched」分派（带 worktrees——验证同轮清理被调）
		await presetDispatch(opened, {
			status: "dispatched",
			reportSeq: 1,
			worktrees: [{ repoRoot: "/fake/main-repo", path: "/fake/wt/main", branch: "workbench/c-agent" }],
		});
		const ghCalls: string[] = [];
		const removerCalls: string[] = [];
		setPrViewGh(fakePrViewGh({ calls: ghCalls }));
		setPrWorktreeRemover(fakePrWorktreeRemover({ calls: removerCalls }));
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = await dispatchOf(opened, "c.md");
		// 分派置 closed + closeNote 含「已由他方清偿」
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.closeNote).toContain("已由他方清偿");
		// gh pr view 零调用（不进入 PR 三态对账）
		expect(ghCalls).toEqual([]);
		// 无 owner 通知：router:pr-closed 查无 submission
		const closedNotice = await opened.storage.submissionByRequest(
			opened.conversationId,
			"router:pr-closed:c.md:1:3",
			context,
		);
		expect(closedNotice).toBeUndefined();
		// 同轮清理被调（dispatchIdOf("c.md") = "c"，单条 worktree）
		expect(removerCalls).toEqual(["c:1"]);
		await opened.harness.close(context);
	});

	it("4.2 条目已 closed 时不进打回分支：awaiting_merge + prs[] 带 closed 未合并记录 → 分派 closed 而非 dispatched、无 router:pr-closed:<file>:<seq>:<round> 投递（gh pr view 不调）", async () => {
		const cwd = tempDir("durable-reconcile-closed-42-");
		seedBacklogEntry(cwd, "c.md", "closed");
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ghCalls: string[] = [];
		// gh pr view 若被调返回 CLOSED（打回分支的输入）；断言不被调用
		setPrViewGh(fakePrViewGh({ calls: ghCalls, state: "CLOSED" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([prRecord()]));
		const record = await dispatchOf(opened, "c.md");
		// 分派 closed 而非打回重置的 dispatched
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.status).not.toBe("dispatched");
		// 无 router:pr-closed:<file>:<seq>:<round> 投递（round 2）
		const closedNotice = await opened.storage.submissionByRequest(
			opened.conversationId,
			"router:pr-closed:c.md:1:2",
			context,
		);
		expect(closedNotice).toBeUndefined();
		// gh pr view 不被调（不进三态对账）
		expect(ghCalls).toEqual([]);
		await opened.harness.close(context);
	});

	it("4.3 条目读不到（readEntryStatus undefined）不触发已清偿收口——分派保持原状态，照常走 PR 三态对账（gh pr view 被调）", async () => {
		const cwd = tempDir("durable-reconcile-closed-43-");
		// 不写条目文件：readEntryStatus 返回 undefined
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const ghCalls: string[] = [];
		setPrViewGh(fakePrViewGh({ calls: ghCalls, state: "OPEN" }));
		await openRoundWithPreset(opened, awaitingMergeRecord([reviewedPr()]));
		const record = await dispatchOf(opened, "c.md");
		// 不触发已清偿收口：分派保持 awaiting_merge
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.closeNote).toBeUndefined();
		// 照常走 PR 三态对账：gh pr view 被调
		expect(ghCalls.length).toBeGreaterThan(0);
		await opened.harness.close(context);
	});

	it("4.4 已 closed 分派不重复处理——二次对账不产生新 commit、不重复调清理接缝（setPrWorktreeRemover 假面计数）", async () => {
		const cwd = tempDir("durable-reconcile-closed-44-");
		seedBacklogEntry(cwd, "c.md", "closed");
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await presetDispatch(opened, {
			status: "dispatched",
			reportSeq: 1,
			worktrees: [{ repoRoot: "/fake/main-repo", path: "/fake/wt/main", branch: "workbench/c-agent" }],
		});
		const removerCalls: string[] = [];
		const ghCalls: string[] = [];
		setPrWorktreeRemover(fakePrWorktreeRemover({ calls: removerCalls }));
		setPrViewGh(fakePrViewGh({ calls: ghCalls }));
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const closed = await dispatchOf(opened, "c.md");
		expect(closed).toMatchObject({ status: "closed" });
		const callsAfterFirst = removerCalls.length;
		expect(callsAfterFirst).toBe(1);
		const closeNoteAfterFirst = closed?.closeNote;
		// 二次对账不产生新 commit / 不重复调清理（直接用 runGatePhase 重跑一次处于 closed 态的分派——不经
		// scan 相位，避开扫描轮写回的 doc.round / nextScanAt）
		const gateCommits: number[] = [];
		const gateReports: unknown[] = [];
		let routerDocCommits = 0;
		opened.harness.observeCommits({
			advance: (publication) => {
				const hasRouterDoc = publication.changes.some(
					(change) =>
						change.type === "document" &&
						change.kind === "change" &&
						change.record.kind === "workbench.router" &&
						change.record.scope.kind === "session",
				);
				if (hasRouterDoc) routerDocCommits += 1;
				gateCommits.push(publication.seq);
			},
			end: () => {},
		});
		// 直接调 gate 相位本体（不经 scan/dispatch）：无请示 → 只跑对账 + 重试清理
		const runtime = {
			snapshot: <T>(token: never, c: typeof context) => opened.harness.snapshot(token, c),
			commit: async (fn: never, c: typeof context) => opened.harness.commit(fn, c),
			report: (r: unknown) => gateReports.push(r),
			now: () => 0,
		} as unknown as Parameters<typeof runGatePhase>[0];
		await runGatePhase(runtime, 3, context);
		// RouterDoc 零新 commit
		expect(routerDocCommits).toBe(0);
		// 不重复调清理接缝
		expect(removerCalls.length).toBe(callsAfterFirst);
		// gh pr view 仍零调用
		expect(ghCalls).toEqual([]);
		// 分派记录原样（closeNote 未被第二轮文案覆盖）
		expect((await dispatchOf(opened, "c.md"))?.closeNote).toBe(closeNoteAfterFirst);
		expect(gateReports).toEqual([]);
		await opened.harness.close(context);
	});
});
