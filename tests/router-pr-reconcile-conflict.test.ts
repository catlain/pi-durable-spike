// PR 冲突对账测试（change router-pr-conflict-reconcile §4 任务 4.2–4.5；批 D2 从 router-pr-reconcile.test.ts
// 拆出——shepherd 200 行阈值，describe 边界拆分先例 router-pr-reconcile-signals.test.ts）。
// 断言面：冲突只留痕 + 告知、不改任何状态——4.2 首次告知 / 4.3 集合未变不重复投 / 4.4 集合变化重新告知
// （键被清）/ 4.5 UNKNOWN 与字段缺失按非冲突。
// 批 D2 同步（change durable-pr-review-gate 任务 4.3 既有测试影响面）：审查接线插在对账写回之后——4.4 第
// 3/4 轮与 4.5 的 PR 会经「清 conflict 键 → 无痕迹 open」短暂成为待审形态并触发审查准备（夹具对账假面对
// 审查查询缺 headRefOid → viewErrors 留痕早退、零写回）；用例内装审查假面防御（防 dispose 路径意外触达
// 生产 gh 面）。4.2/4.3 的 PR 恒带 conflict 键（非待审）→ 审查幂等早退，无需假面。
// 时序形态与隔离纪律同 router-pr-reconcile.test.ts（openRoundWithPreset 单源 + pr-reconcile-testkit 假接缝）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { setGateRunner } from "../durable-ext/router-pr-gate-seams";
import { dispatchWorktreeRoot } from "../durable-ext/paths";
import { setLedgerRegistrar, setPrViewGh, setReconcileGit } from "../durable-ext/router-pr-seams";
import type { GhRunner } from "../durable-ext/router-pr-types";
import {
	awaitingMergeRecord,
	context,
	fakeLedgerRegistrar,
	fakePrViewGh,
	fakeReconcileGit,
	openRoundWithPreset,
	PR_URL,
	prRecord,
	prRecord2,
	restorePrReconcileFakes,
	REPO_ROOT,
} from "./support/pr-reconcile-testkit";
import { fakeGateRunner, installDefaultPrReviewFakes, restorePrReviewFakes } from "./support/pr-review-testkit";
import { awaitSleepingRound, dispatchOf, nextRound, openRouterHarness, armRoute, routerRoute, runRoundsUntil } from "./support/router-harness";
import { CLASSIFICATIONS_JSON } from "./support/owner-harness";

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
	restorePrReviewFakes();
});

/** 外层仓检出夹具（dispatchIdOf("c.md") = "c"；worktreePathOf 按 wt.path = dispatchWorktreeRoot 比对）。 */
const OUTER_WT = dispatchWorktreeRoot("c");

/**
 * 组合 view 假面（批 D2）：审查查询（number,files,headRefOid）返回绿态事实，其余透传对账假面——
 * 待审 PR 的审查准备要走通 viewPrFiles（缺 headRefOid 会走 viewErrors 留痕，但缺检出记录的 failures 桶
 * 在 view 之前就写 review.reject 痕迹，破冲账断言——所以检出与 view 都要齐、门禁绿后无 faux 裁决零写回）。
 */
function withReviewView(reconcile: GhRunner): GhRunner {
	return async (args, cwd, timeoutMs) => {
		if (args.some((arg) => arg.includes("number,files,headRefOid"))) {
			return {
				stdout: JSON.stringify({ number: 11, headRefOid: "a".repeat(40), files: [{ path: "git/github.com/catlain/docs/agent/x.md" }] }),
				stderr: "",
			};
		}
		return reconcile(args, cwd, timeoutMs);
	};
}

/** 审查防御三件套（4.4 / 4.5 共用）：gate 绿假面（text 带合法摘要行——零文本对 zeroErrorZeroWarn 按红）+ worktrees。 */
function installReviewDefense(): { repoRoot: string; path: string; branch: string } {
	setGateRunner(fakeGateRunner({ ok: true, text: "== 0 ERROR / 0 WARN" }));
	return { repoRoot: REPO_ROOT, path: OUTER_WT, branch: "workbench/c-agent" };
}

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
		// 批 D2 同步：清键后的 open 无痕迹 PR 触发审查——检出 + view + gate 绿假面齐备、faux 无合格裁决
		//（routerRoute 缺省纯文本）→ 审查留痕零写回，冲账断言不变；先装三件套再覆盖 gate 绿假面（顺序不能反）
		installDefaultPrReviewFakes();
		const wt = installReviewDefense();
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		setPrViewGh(fakePrViewGh({ state: "OPEN", mergeable: "CONFLICTING" }));
		setReconcileGit(fakeReconcileGit());
		setLedgerRegistrar(fakeLedgerRegistrar());
		await openRoundWithPreset(opened, { ...awaitingMergeRecord([prRecord(), prRecord2()]), worktrees: [wt] });
		// 第 2 轮：两张 open PR 均 CONFLICTING → 投一次（集合变化）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context)).toBeDefined();
		expect((await dispatchOf(opened, "c.md"))?.prs).toEqual([
			{ ...prRecord(), conflict: true },
			{ ...prRecord2(), conflict: true },
		]);
		// 第 3 轮：PR#1 转 MERGEABLE（不再冲突）、PR#2 仍 CONFLICTING → 集合变化（PR#1 的键被清）→ 投一次
		const round3Calls: string[] = [];
		setPrViewGh(withReviewView(async (args) => {
			round3Calls.push(args.join(" "));
			const mergeable = args[2] === PR_URL ? "MERGEABLE" : "CONFLICTING";
			return { stdout: JSON.stringify({ state: "OPEN", mergeable }), stderr: "" };
		}));
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await nextRound(opened.harness, opened.taskId);
		// 条件驱动：两张 open PR 各被对账一次即轮转结束
		await runRoundsUntil(opened.harness, opened.taskId, () => round3Calls.length >= 2);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:3", context)).toBeDefined();
		const after3 = await dispatchOf(opened, "c.md");
		expect(after3?.prs).toEqual([prRecord(), { ...prRecord2(), conflict: true }]);
		// 第 4 轮：PR#2 也转 MERGEABLE → 集合变化（清键），但无新冲突 → 不投告知
		const round4Calls: string[] = [];
		setPrViewGh(withReviewView(fakePrViewGh({ calls: round4Calls, state: "OPEN", mergeable: "MERGEABLE" })));
		await nextRound(opened.harness, opened.taskId);
		await runRoundsUntil(opened.harness, opened.taskId, () => round4Calls.length >= 2);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:4", context)).toBeUndefined();
		const after4 = await dispatchOf(opened, "c.md");
		expect(after4?.prs).toEqual([prRecord(), prRecord2()]);
		await opened.harness.close(context);
	});

	it("4.5 mergeable: UNKNOWN 与字段缺失 → 按非冲突处理：无留痕、无告知", async () => {
		// 批 D2 同步（同 4.4）：无 conflict 键的 open PR 是待审形态——防御三件套 + 无合格裁决零写回
		installDefaultPrReviewFakes();
		const wt = installReviewDefense();
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		// 第 2 轮：UNKNOWN（GitHub 异步计算瞬时态）→ 非冲突
		setPrViewGh(withReviewView(fakePrViewGh({ state: "OPEN", mergeable: "UNKNOWN" })));
		setReconcileGit(fakeReconcileGit());
		setLedgerRegistrar(fakeLedgerRegistrar());
		await openRoundWithPreset(opened, { ...awaitingMergeRecord([prRecord(), prRecord2()]), worktrees: [wt] });
		const after2 = await dispatchOf(opened, "c.md");
		expect(after2).toMatchObject({ status: "awaiting_merge" });
		expect(after2?.prs).toEqual([prRecord(), prRecord2()]); // 无 conflict 键留痕
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:2", context)).toBeUndefined();
		// 第 3 轮：mergeable 字段缺失（缺省不写）→ 同样按非冲突
		const round3Calls: string[] = [];
		setPrViewGh(withReviewView(fakePrViewGh({ calls: round3Calls, state: "OPEN" })));
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await nextRound(opened.harness, opened.taskId);
		await runRoundsUntil(opened.harness, opened.taskId, () => round3Calls.length >= 2);
		const after3 = await dispatchOf(opened, "c.md");
		expect(after3?.prs).toEqual([prRecord(), prRecord2()]);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:pr-conflict:c.md:1:3", context)).toBeUndefined();
		await opened.harness.close(context);
	});
});
