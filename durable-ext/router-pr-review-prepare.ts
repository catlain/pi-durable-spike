// PR 审查相位的准备面（change durable-pr-review-gate 任务 4.2，design D5；从流程模块拆出——shepherd
// 200 行阈值，先例「输入组装 / 执行面 / 写回面切分」）。门禁前的事实收集与三桶分类：
// - viewPrFiles：`gh pr view --json number,files,headRefOid`（对账查询面 viewGh；headRefOid 是合并锁，
//   缺 = 失败留痕跳过——同对账「以本轮 gh 结果为准」口径）；
// - collectPrReviewBuckets：逐待审 PR view + runPrGate 三分支分类（红 → failures 拒绝处置；manual →
//   manuals 留人；绿 → passing 进审查清单）；view 失败的 PR 本轮跳过下轮重试。
// - entryTextOf / worktreePathOf：条目全文与检出定位（命令清单边界判定依据 / deleteRemoteBranch 跑点）。
// 全部 IO（gh / 门禁进程 / backlog 读）在 durable commit 外（Design Note §7）；门禁永不抛（runPrGate
// 兜底），view 异常兜底 catch 归失败。
import { readFileSync } from "node:fs";
import type { PrRecord, WorktreeRecord } from "./dispatch-record.ts";
import { backlogEntryPaths } from "./scan-input.ts";
import { runPrGate } from "./router-pr-gate.ts";
import { viewPr } from "./router-pr-seams.ts";
import type { GateFailure, ManualMark } from "./router-pr-review-writeback.ts";
import { DEFAULT_ROUTER_CWD } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";
import { GH_TIMEOUT_MS } from "./router-pr-types.ts";
import { describeError, samePath } from "./worktree-git.ts";
import { dispatchWorktreeRoot, OUTER_REPO_SLUG } from "./paths.ts";

/** 绿清单单支（门禁 pass 后进命令的 PR 上下文；结算时投影为 ReviewTarget、命令组装投影为 PrReviewTarget）。 */
export type PassItem = {
	readonly pr: PrRecord;
	readonly number?: number;
	/** head OID（--match-head-commit 锁；view 重取）。 */
	readonly headOid: string;
	/** 该 PR 对应检出 path（deleteRemoteBranch 跑点）。 */
	readonly wtPath: string;
	/** PR 变更文件（view --json files；命令清单与门禁共用）。 */
	readonly files: readonly string[];
	/** 门禁绿摘要（命令清单展示）。 */
	readonly gateText: string;
};

/** 三桶分类结果（collectPrReviewBuckets 产出；failures / manuals 程序侧直接处置，passing 进命令）。 */
export type PrReviewBuckets = {
	readonly failures: readonly GateFailure[];
	readonly manuals: readonly ManualMark[];
	readonly passing: readonly PassItem[];
	/** view 失败的 PR（本轮跳过下轮重试；url + 原因）。 */
	readonly viewErrors: readonly string[];
};

/** PR 对应检出 path（外层仓按 dispatchWorktreeRoot 比对先例；岛仓按 repoRoot；缺 = undefined）。 */
export function worktreePathOf(pr: PrRecord, worktrees: readonly WorktreeRecord[] | undefined, dispatchId: string): string | undefined {
	if (pr.repo === OUTER_REPO_SLUG) {
		return worktrees?.find((wt) => samePath(wt.path, dispatchWorktreeRoot(dispatchId)))?.path;
	}
	return worktrees?.find((wt) => samePath(wt.repoRoot, pr.repoRoot))?.path;
}

/** 条目全文（backlogEntryPaths 两层候选逐个试，读不到 = ""——边界判定依据；先例 dispatch-worktree.readEntryText）。 */
export function entryTextOf(cwd: string | undefined, file: string): string {
	for (const path of backlogEntryPaths(cwd ?? DEFAULT_ROUTER_CWD, file)) {
		try {
			return readFileSync(path, "utf-8");
		} catch {
			// 两层候选逐个试；都不存在 = 空文本（命令前缀注明按 diff 自身语义审）
		}
	}
	return "";
}

/** gh pr view --json number,files,headRefOid 解析（审查准备事实；失败 = { ok:false, text } 留痕跳过）。 */
export async function viewPrFiles(pr: PrRecord): Promise<{ ok: true; number?: number; files: string[]; headOid: string } | { ok: false; text: string }> {
	try {
		const { stdout } = await viewPr(["pr", "view", pr.url ?? "", "--json", "number,files,headRefOid"], pr.repoRoot, GH_TIMEOUT_MS);
		const payload = JSON.parse(stdout) as { number?: unknown; files?: unknown; headRefOid?: unknown };
		const headOid = typeof payload.headRefOid === "string" ? payload.headRefOid : "";
		if (headOid === "") return { ok: false, text: `gh pr view 未回 headRefOid（合并锁取不到）：${stdout.slice(0, 200)}` };
		const files = Array.isArray(payload.files)
			? payload.files.map((f) => (typeof (f as { path?: unknown })?.path === "string" ? (f as { path: string }).path : "")).filter((f) => f !== "")
			: [];
		return { ok: true, ...(typeof payload.number === "number" ? { number: payload.number } : {}), files, headOid };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}

/** 审查对象判定（幂等早退第三条件的展开）：open + 无 review 痕迹 + 非冲突 + url 可定位。 */
export function pendingReviewPrs(record: DispatchRecord): PrRecord[] {
	return (record.prs ?? []).filter(
		(pr) => pr.state === "open" && pr.review === undefined && pr.conflict !== true && typeof pr.url === "string" && pr.url !== "",
	);
}

/** 逐待审 PR view + 门禁三分支分类（文件头三桶；门禁跑点 = PR 对应检出，缺检出记录归红——不能无检出放行）。 */
export async function collectPrReviewBuckets(record: DispatchRecord, dispatchId: string): Promise<PrReviewBuckets> {
	const failures: GateFailure[] = [];
	const manuals: ManualMark[] = [];
	const passing: PassItem[] = [];
	const viewErrors: string[] = [];
	for (const pr of pendingReviewPrs(record)) {
		const wtPath = worktreePathOf(pr, record.worktrees, dispatchId);
		if (wtPath === undefined) {
			failures.push({ url: pr.url ?? "", repoRoot: pr.repoRoot, text: `门禁无法实跑：缺 ${pr.repo} 的检出记录（WorktreeRecord）` });
			continue;
		}
		const view = await viewPrFiles(pr);
		if (!view.ok) {
			viewErrors.push(`${pr.url}: ${view.text}`);
			continue;
		}
		const gate = await runPrGate({ pr, files: view.files, worktrees: record.worktrees, dispatchId });
		if (gate.verdict === "fail") failures.push({ url: pr.url ?? "", repoRoot: pr.repoRoot, text: gate.text });
		else if (gate.verdict === "manual") manuals.push({ url: pr.url ?? "", note: gate.note });
		else passing.push({ pr, ...(view.number !== undefined ? { number: view.number } : {}), headOid: view.headOid, wtPath, files: view.files, gateText: gate.text });
	}
	return { failures, manuals, passing, viewErrors };
}
