// PR 审查的裁决结算面（change durable-pr-review-gate 任务 4.2，design D2 / D3 / D8；写回单源在
// router-pr-review-writeback.ts——shepherd 阈值切分）。两支裁决结算 + 报告落盘；全部 IO（gh / git /
// 报告写盘）在 durable commit 外先行完成（Design Note §7）。
// ③ reject settleReject：逐 PR close（comment = reason 导语 + Critical 全文；findings 读不到退化仅
//    reason 并留痕注明）→ close 成功才写 review.reject + reportPath → 同一 commit 清空 ruling；
//    close 失败的 PR 不写痕迹（痕迹写了就不再触发、close 必须可重试——下轮重审）；不当轮打回。
// ④ approve settleApprove：逐 PR mergePrSquash（head OID 锁）→ 成功的删远端分支 + Warning comment；
//    返回 = 是否有合并成功（true 时调用方可复调对账推进归档 / 收口——归档判 prs[].state，需对账先翻
//    merged）。合并失败：失败的 PR 不写 approve 痕迹（note 记摘要）+ 同一 commit 清空 ruling（design
//    D8 取 (a)——下轮判「无 review 痕迹」重走完整审查）；成功的照写（下轮对账翻 merged 时删键）。
import type { Context } from "@earendil-works/chord/context";
import type { PrRecord } from "./dispatch-record.ts";
import type { Ruling } from "./gate-contract.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { closePr, commentPr, deleteRemoteBranch, mergePrSquash } from "./router-pr-dispose.ts";
import {
	buildPrReviewReport,
	criticalText,
	warningText,
	writePrReviewReport,
	type PrReviewFindings,
} from "./router-pr-review-report.ts";
import { commitReviewState, prByUrl, briefOf } from "./router-pr-review-writeback.ts";

/** 单支待审 PR 的结算上下文（流程模块构造：门禁与 view 产出字段全集；本模块只消费）。 */
export type ReviewTarget = {
	readonly pr: PrRecord;
	readonly number?: number;
	/** head OID（--match-head-commit 锁；view 重取）。 */
	readonly headOid: string;
	/** 该 PR 对应检出 path（deleteRemoteBranch 跑点）。 */
	readonly wtPath: string;
	/** 审查报告路径（结算前已落盘）。 */
	readonly reportPath: string;
};

/**
 * ③ reject 结算：见文件头。close 失败 → 该 PR 不写痕迹（下轮重审——reject 痕迹写了就不再触发，
 * close 失败必须可重试，代价一轮重审的模型调用换状态一致）。
 */
export async function settleReject(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	targets: readonly ReviewTarget[],
	ruling: Ruling,
	findings: PrReviewFindings | undefined,
	now: () => number,
	ctx: Context,
): Promise<void> {
	const at = now();
	const critical = criticalText(findings);
	const comment = findings === undefined
		? `PR 审查 reject（第 ${round} 轮）：${ruling.reason}\n（findings 文件未取到，Critical 全文缺失——明细见审查报告）`
		: `PR 审查 reject（第 ${round} 轮）：${ruling.reason}\n${critical}`;
	const written: string[] = [];
	const errors: string[] = [];
	for (const target of targets) {
		const closed = await closePr({ url: target.pr.url ?? "", repoRoot: target.pr.repoRoot, comment });
		if (!closed.ok) {
			errors.push(`${target.pr.url}: ${closed.text}`);
			continue;
		}
		written.push(target.pr.url ?? "");
	}
	if (errors.length > 0) {
		runtime.report(new Error(`条目 ${file} 审查 reject 处置部分未完成（${errors.length} 条，PR 保持 open 下轮重审）：\n${errors.join("\n")}`));
	}
	if (written.length === 0) return;
	await commitReviewState(
		runtime,
		file,
		seq,
		(record) => {
			for (const url of written) {
				const pr = prByUrl(record, url);
				if (pr === undefined || pr.review !== undefined) continue;
				pr.review = {
					verdict: "reject",
					reportPath: targets.find((t) => (t.pr.url ?? "") === url)?.reportPath ?? "",
					at,
				};
			}
			delete record.ruling;
		},
		ctx,
	);
}

/** approve 的 Warning 留痕 comment（Warning 原文 + reason 导语；无 Warning 返回 undefined——不调用）。 */
function warningComment(ruling: Ruling, findings: PrReviewFindings | undefined): string | undefined {
	const warning = warningText(findings);
	if (warning === "") return undefined;
	return `PR 审查 approve（Warning 原文留痕）：${ruling.reason}\n${warning}`;
}

/**
 * ④ approve 结算：见文件头。Warning comment / 删分支失败只留痕不阻断（合并已成功——痕迹与对账
 * 照走；删分支由收口清理面下轮兜底）。
 */
export async function settleApprove(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	targets: readonly ReviewTarget[],
	ruling: Ruling,
	findings: PrReviewFindings | undefined,
	now: () => number,
	ctx: Context,
): Promise<boolean> {
	const at = now();
	const comment = warningComment(ruling, findings);
	const merged: string[] = [];
	const failed: { url: string; text: string }[] = [];
	for (const target of targets) {
		const mergedPr = await mergePrSquash({ url: target.pr.url ?? "", repoRoot: target.pr.repoRoot, expectedHeadOid: target.headOid });
		if (!mergedPr.ok) {
			failed.push({ url: target.pr.url ?? "", text: mergedPr.text });
			continue;
		}
		if (comment !== undefined) {
			await commentPr({ url: target.pr.url ?? "", repoRoot: target.pr.repoRoot, body: comment });
		}
		const removed = await deleteRemoteBranch({ branch: target.pr.branch, wtPath: target.wtPath });
		if (!removed.ok) {
			runtime.report(new Error(`条目 ${file} ${target.pr.url} 已合并但删远端分支失败（下轮对账兜底重试）：${removed.text}`));
		}
		merged.push(target.pr.url ?? "");
	}
	if (failed.length > 0) {
		const digest = failed.map((f) => `${f.url}: ${briefOf(f.text)}`).join("\n");
		runtime.report(new Error(`条目 ${file} 审查 approve 后合并执行失败 ${failed.length}/${targets.length} 条（失败的 PR 保持 open 下轮重走完整审查）：\n${digest}`));
	}
	const approvedUrls = new Set(merged);
	const failedUrls = new Map(failed.map((f) => [f.url, f.text]));
	await commitReviewState(
		runtime,
		file,
		seq,
		(record) => {
			for (const target of targets) {
				const url = target.pr.url ?? "";
				const pr = prByUrl(record, url);
				if (pr === undefined || pr.review !== undefined) continue;
				if (approvedUrls.has(url)) {
					pr.review = { verdict: "approve", reportPath: target.reportPath, at };
				} else if (failedUrls.has(url)) {
					pr.note = `第 ${round} 轮裁决 approve 后合并执行失败，下轮重走完整审查：${briefOf(failedUrls.get(url) ?? "")}`;
				}
			}
			delete record.ruling;
		},
		ctx,
	);
	return merged.length > 0;
}

/**
 * 一次裁决的全部待审 PR 报告落盘（每 PR 一份——文件名带各自 repo/number，正文同一 findings；写失败
 * 只收集 errors 由调用方留痕，不阻断写回——痕迹缺 reportPath 的极端态，报告下轮重审再产出）。
 */
export function writeReviewReports(
	targets: readonly ReviewTarget[],
	input: {
		readonly file: string;
		readonly round: number;
		readonly verdict: "approve" | "reject";
		readonly reason: string;
		readonly findings: PrReviewFindings | undefined;
		readonly findingsReadNote: string | undefined;
		readonly now: () => number;
	},
): { ok: boolean; errors: string[] } {
	const { file, round, verdict, reason, findings, findingsReadNote } = input;
	const prLines = targets.map((t) => `${t.pr.repo}#${t.number ?? "?"} ${t.pr.url}（分支 ${t.pr.branch}，门禁绿）`);
	const errors: string[] = [];
	for (const target of targets) {
		const report = buildPrReviewReport({ file, round, verdict, reason, findings, findingsReadNote, prLines, at: input.now() });
		const written = writePrReviewReport(target.reportPath, report);
		if (!written.ok) errors.push(`${target.reportPath}: ${written.text}`);
	}
	return { ok: errors.length === 0, errors };
}
