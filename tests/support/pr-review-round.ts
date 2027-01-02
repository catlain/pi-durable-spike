// PR 审查集成的推轮用例单源（change durable-pr-review-gate 批 D2 任务 4.3——runArchiveRound 同构新写，
// 不抽公共：假面族与生命周期状态不同）。真循环形态：openRouterHarness → 注入审查链路假面 + faux 审查路由
// → 预置 awaiting_merge 分派 → nextRound（gate 相位跑 reconcilePrStates → 写回 → 审查接线 → 复调/归档/收口）
// → awaitSleepingRound 断言稳定态。多轮用例传 rounds（合并失败下轮重审等）。
// 隔离纪律：对账 / 归档缺省假面随 openRouterHarness 注入；审查链路（view / diff / gate / merge / mergeGit）
// 全走本单源的假面 + 生命周期状态机（pr-review-route-fixtures），绝不真实 gh / git / npm。
import { RouterDoc } from "../../durable-ext/router-doc";
import { dispatchWorktreeRoot } from "../../durable-ext/paths";
import { setGateRunner, type GateProcessRunner } from "../../durable-ext/router-pr-gate-seams";
import { setLedgerRegistrar, setMergeGh, setMergeGit, setPrViewGh, setReconcileGit, setReviewGh } from "../../durable-ext/router-pr-seams";
import type { GhRunner } from "../../durable-ext/router-pr-types";
import type { DispatchRecord } from "../../durable-ext/router-doc";
import type { WorktreeGitRunner } from "../../durable-ext/worktree-types";
import { context, fakeLedgerRegistrar, fakePrViewGh, fakeReconcileGit, presetDispatch, prRecord, REPO_ROOT, type LedgerCall } from "./pr-reconcile-testkit";
import { awaitingMergeRecord } from "./pr-reconcile-testkit";
import { openReportsIsolation } from "./pr-review-gate-testkit";
import { fakeMergeGit } from "./pr-review-testkit";
import { fakePrReviewActionGh, fakePrReviewViewGh, prReviewRoute, prReviewWithArchiveRoute, type ReviewLifecycle } from "./pr-review-route-fixtures";
import { ARCHIVE_URL } from "./archive-gate-testkit";
import type { RulingToolArgs } from "./ruling-fixtures";
import { awaitSleepingRound, nextRound, openRouterHarness, type RouterOpened } from "./router-harness";
import { nowClock } from "./router-rotation";

/** 审查集成用例的标准 PR（外层仓 open #33——与 pr-review-gate-testkit 的 REVIEW_URL 同一夹具事实）。 */
export function reviewOpenPr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { ...prRecord(), url: "https://github.com/catlain/agent-home/pull/33", number: 33, ...overrides };
}

/** 外层仓检出夹具（dispatchIdOf("c.md") = "c"；worktreePathOf 按 wt.path = dispatchWorktreeRoot 比对）。 */
export function reviewWorktree(): { repoRoot: string; path: string; branch: string } {
	return { repoRoot: REPO_ROOT, path: dispatchWorktreeRoot("c"), branch: "workbench/c-agent" };
}

export type ReviewRoundOptions = {
	/** 分派 prs（缺省 = reviewOpenPr() 单张待审）；归档 / 多 PR 用例自定义。 */
	readonly prs?: readonly Record<string, unknown>[];
	/** 分派其他字段覆盖（route / changeName / autoMerge 场景经 options.autoMerge 走 doc 顶层）。 */
	readonly overrides?: Record<string, unknown>;
	/** doc 顶层 autoMerge（false = 关开关用例）。 */
	readonly autoMerge?: boolean;
	/** 审查 view 假面的 files（保护路径用例传 git-guard / adr 路径）。 */
	readonly viewFiles?: readonly string[];
	/** 对账 view 的 mergeable（CONFLICTING 不进审查用例）。 */
	readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	/** 门禁进程假面（缺省绿 + 合法摘要行）。 */
	readonly gateOk?: boolean;
	readonly gateText?: string;
	/** faux 审查路由的裁决应答（对象 = submit_ruling / 字符串 = 纯文本无合格裁决）。 */
	readonly ruling: RulingToolArgs | string;
	/** findings JSON（route 应答时写入命令给定的临时路径）。 */
	readonly findings?: object | string;
	/** merge 抛错注入（合并失败下轮重审用例）。 */
	readonly mergeError?: string;
	/** merge 前几次失败（配合 mergeError：1 = 仅首跳失败，第二轮重审成功）。 */
	readonly mergeFailTimes?: number;
	/** 归档命令裁决（approve 全链用例传 ARCHIVE_APPROVE——复调后同轮归档命令的应答；不传 = 归档命令不裁决）。 */
	readonly archiveRuling?: RulingToolArgs | string;
	/** 推进轮数（缺省 1）。 */
	readonly rounds?: number;
};

export type ReviewRoundResult = {
	readonly opened: RouterOpened;
	/** 报告目录隔离（close 时 restore——绝不写真实 ~/.pi/durable/）。 */
	readonly isolation: { readonly dir: string; readonly restore: () => void };
	/** 生命周期状态（merged / closed 翻转标记——断言处置确实发生过）。 */
	readonly lifecycle: ReviewLifecycle;
	/** merge / close / comment 调用记录（args 串）。 */
	readonly actionCalls: string[];
	/** 删远端分支 git 调用记录。 */
	readonly mergeGitCalls: string[];
	/** 门禁进程调用记录（command / args / cwd）。 */
	readonly gateCalls: { command: string; args: string; cwd: string }[];
	/** diff gh 调用记录。 */
	readonly diffCalls: string[];
	/** 对账 gh 调用记录。 */
	readonly viewCalls: string[];
	/** 台账登记调用记录。 */
	readonly ledgerCalls: LedgerCall[];
};

/**
 * 「第一轮入睡 → 注入审查链路假面与 faux 审查路由 → 预置 awaiting_merge 分派（+ autoMerge）→ 推进
 * rounds 轮 → 稳定态」的用例单源；断言直接用返回的记录面与 opened。
 */
export async function runReviewRound(options: ReviewRoundOptions): Promise<ReviewRoundResult> {
	const opened = await openRouterHarness();
	const isolation = openReportsIsolation();
	await awaitSleepingRound(opened.harness, opened.taskId, 2);
	const lifecycle: ReviewLifecycle = { merged: false, closed: false };
	const actionCalls: string[] = [];
	const mergeGitCalls: string[] = [];
	const gateCalls: { command: string; args: string; cwd: string }[] = [];
	const diffCalls: string[] = [];
	const viewCalls: string[] = [];
	const ledgerCalls: LedgerCall[] = [];
	setPrViewGh(fakePrReviewViewGh(lifecycle, { files: options.viewFiles, mergeable: options.mergeable, calls: viewCalls }));
	setMergeGh(fakePrReviewActionGh(lifecycle, { calls: actionCalls, mergeError: options.mergeError, mergeFailTimes: options.mergeFailTimes }));
	setMergeGit((async (args: readonly string[]) => {
		mergeGitCalls.push(args.join(" "));
		return { stdout: "", stderr: "" };
	}) as WorktreeGitRunner);
	const gateRunner = (async (command: string, args: readonly string[], cwd: string) => {
		gateCalls.push({ command, args: args.join(" "), cwd });
		return { ok: options.gateOk !== false, text: options.gateText ?? "== 0 ERROR / 0 WARN" };
	}) as unknown as GateProcessRunner;
	setGateRunner(gateRunner);
	setReviewGh((async (args: readonly string[]) => {
		diffCalls.push(args.join(" "));
		return { stdout: `diff --git a/x.md b/x.md（${args[2]}）\n`, stderr: "" };
	}) as GhRunner);
	// 对账面重装可记录假面（installDefaultPrReconcileFakes 的缺省面无记录）；台账用记录面
	setReconcileGit(fakeReconcileGit());
	setLedgerRegistrar(fakeLedgerRegistrar({ calls: ledgerCalls }));
	if (options.archiveRuling !== undefined) {
		const ruling = options.ruling;
		const archive = options.archiveRuling;
		opened.faux.setResponses(Array.from({ length: 60 }, () => prReviewWithArchiveRoute(ruling, archive, { findings: options.findings })));
	} else {
		const ruling = options.ruling;
		opened.faux.setResponses(Array.from({ length: 60 }, () => prReviewRoute(ruling, { findings: options.findings })));
	}
	if (options.autoMerge !== undefined) {
		await opened.harness.commit(async (tx) => {
			(await tx.doc(RouterDoc)).autoMerge = options.autoMerge;
		}, context);
	}
	const prs = options.prs ?? [reviewOpenPr()];
	const record = {
		...awaitingMergeRecord(prs as never),
		route: "change",
		changeName: "y",
		worktrees: [reviewWorktree()],
		...options.overrides,
	} as Partial<DispatchRecord> & Pick<DispatchRecord, "status">;
	await presetDispatch(opened, record);
	const rounds = options.rounds ?? 1;
	for (let i = 0; i < rounds; i++) {
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3 + i);
	}
	// 手动钟推进后 nowClock 已变——返回时点快照断言用（无消费者时忽略）
	void nowClock();
	return { opened, isolation, lifecycle, actionCalls, mergeGitCalls, gateCalls, diffCalls, viewCalls, ledgerCalls };
}

/** 归档 PR 夹具（phase archive、外层仓、workbench/c-archive 分支——与 archive-gate-testkit 同一 URL/分支事实）。 */
export function archiveOpenPr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		...prRecord(),
		url: ARCHIVE_URL,
		number: 99,
		branch: "workbench/c-archive",
		phase: "archive",
		...overrides,
	};
}

/** merged work PR 夹具（全 merged 前置态——归档 PR 审查用例的工作 PR 侧）。 */
export function mergedWorkPr(): Record<string, unknown> {
	return { ...prRecord(), state: "merged", mergedAt: "2027-01-01T10:00:00Z", mergeCommit: "c".repeat(40) };
}

/** 对账面恢复生产（不需要审查假面的既有用例共用形态——本文件不直接消费，导出给测试文件 afterEach）。 */
export { fakePrViewGh };
