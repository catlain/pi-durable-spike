// PR 审查相位流程（change durable-pr-review-gate 任务 4.2，design D1 / D2 / D3 / D7 / D8；对偶
// router-archive-gate.ts 同构新写、不抽公共——:63-65 注释先例：cwd 语义 / requestId / 输入组装各有语境）。
// 触发点：reconcileOneDispatch 写回 commit 之后（接线归批 D2 任务 4.3——本批定义不接线）。
// 幂等早退四条件（design D1 + D8 精确化）：分派缺失 / status ≠ awaiting_merge / 无「state === open
// 且无 review 痕迹且 mergeable ≠ CONFLICTING（conflict 键）」的 PR（work 与 archive phase 都含，
// pendingReviewPrs 展开）/ autoMerge === false——各条件 return false。
// 流程：门禁三桶分类（router-pr-review-prepare.ts）→ 红 disposeGateFailures（关闭留痕不进命令）+
// manual markManualReviews（留人痕迹）→ 绿清单非空时提交审查命令（mkdtemp 临时目录：gh pr diff 逐 PR
// 落盘 + findings.json 路径给命令；configureRouterCwd → submit（requestId
// `router:pr-review:<file>:<seq>:<round>`，whenBusy followUp）→ submission.wait → realignRouterCwd →
// 读 findings）→ rulingFromDoc 结算四分支（无合格裁决 / ask_user → 按 D8 留痕不处置；reject →
// settleReject；approve → 报告落盘 + settleApprove）。
// 同轮复调形态（design D8 回写待主会话）：settleApprove 返回「有合并成功」布尔——合并成功后 PrRecord
// .state 仍 open（翻 merged 归对账 MERGED 分支，含 D13 台账登记），直接复调 maybeStartArchiveFlow /
// maybeCloseMergedDispatch 会在 state 未翻时早退无效；本函数把信号返回给调用方（批 D2 接线点），接线
// 点据此复调 reconcilePrStates（对账入口：翻 merged + 台账 + 写回 commit + 尾部既有归档 / 收口接线）。
// 选信号形态而非审查模块直接 import reconcilePrStates：D2 接线后 reconcile → review → reconcile 会成
// 循环 import；信号形态零环、语义显式。
// 纪律：全部 IO（gh / git / diff 与 findings 临时文件 / 报告落盘）在 durable commit 外；commit 回调内
// 禁 IO / 禁 api 级调用（Design Note §7）；临时目录 finally rmSync（findings 读取在 rm 前——结算先于
// 清理）。测试全走假面（router-pr-seams / router-pr-gate-seams 注入），绝不真实 gh / git / npm。
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { DispatchRecord } from "./dispatch-record.ts";
import { dispatchIdOf } from "./dispatch-worktree.ts";
import { changeNameOf, prReviewCommandInput, type PrReviewTarget } from "./stage-command-input.ts";
import { configureRouterCwd, realignRouterCwd, stageCommandCwd } from "./router-cwd.ts";
import { RouterDoc } from "./router-doc.ts";
import { rulingFromDoc } from "./router-gate-resolve.ts";
import { reviewGhRun } from "./router-pr-seams.ts";
import { entryTextOf, collectPrReviewBuckets, pendingReviewPrs } from "./router-pr-review-prepare.ts";
import { readPrReviewFindings, prReviewReportPath } from "./router-pr-review-report.ts";
import { settleApprove, settleReject, writeReviewReports, type ReviewTarget } from "./router-pr-review-settle.ts";
import { disposeGateFailures, markManualReviews } from "./router-pr-review-writeback.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { GH_TIMEOUT_MS } from "./router-pr-types.ts";
import { describeError } from "./worktree-git.ts";

/**
 * 审查相位入口（文件头流程；返回 = 本轮 approve 且有合并成功——调用方据此复调对账推进归档 / 收口，
 * 见文件头「同轮复调形态」）。
 */
export async function maybeStartPrReview(runtime: LoopRuntime, round: number, file: string, ctx: Context): Promise<boolean> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const record = doc?.dispatches[file];
	if (record === undefined || record.status !== "awaiting_merge") return false;
	if (doc?.autoMerge === false) return false;
	const seq = record.reportSeq;
	const conversationId = doc?.routerConversationId;
	if (seq === undefined) {
		console.error(`[router] 条目 ${file} PR 审查无法触发（无请示序号），下一轮对账重试`);
		return false;
	}
	if (pendingReviewPrs(record).length === 0) return false;
	const buckets = await collectPrReviewBuckets(record, dispatchIdOf(file));
	if (buckets.viewErrors.length > 0) {
		runtime.report(new Error(`条目 ${file} ${buckets.viewErrors.length} 条 PR 审查准备失败（view 报错，本轮跳过下轮重试）：\n${buckets.viewErrors.join("\n")}`));
	}
	await disposeGateFailures(runtime, round, file, seq, buckets.failures, () => runtime.now(), ctx);
	await markManualReviews(runtime, file, seq, buckets.manuals, () => runtime.now(), ctx);
	if (buckets.passing.length === 0 || conversationId === undefined) return false;
	return requestPrReviewRuling(runtime, round, file, seq, conversationId, record, doc?.cwd, buckets.passing, ctx);
}

/**
 * 提交审查命令并结算（形态同 requestArchiveRuling：configure → submit → wait → 校回；不抽共用——
 * cwd 语义 / requestId / 输入组装各有语境，归档版注释先例）。返回 = approve 且有合并成功。
 */
async function requestPrReviewRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	conversationId: ConversationId,
	record: DispatchRecord,
	routerCwd: string | undefined,
	passing: readonly import("./router-pr-review-prepare.ts").PassItem[],
	ctx: Context,
): Promise<boolean> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle === undefined) {
		console.error(`[router] 条目 ${file} PR 审查命令无法提交（router 会话未接线），下一轮对账重试`);
		return false;
	}
	const tmpDir = mkdtempSync(join(tmpdir(), "durable-pr-review-"));
	try {
		const targets: ReviewTarget[] = [];
		const cmdTargets: PrReviewTarget[] = [];
		const diffErrors: string[] = [];
		for (const item of passing) {
			const diffPath = join(tmpDir, `pr-${item.number ?? "x"}.diff`);
			try {
				const { stdout } = await reviewGhRun(["pr", "diff", item.pr.url ?? ""], item.pr.repoRoot, GH_TIMEOUT_MS);
				writeFileSync(diffPath, stdout, "utf-8");
			} catch (error) {
				diffErrors.push(`${item.pr.url}: ${describeError(error)}`);
				continue;
			}
			targets.push({
				pr: item.pr,
				...(item.number !== undefined ? { number: item.number } : {}),
				headOid: item.headOid,
				wtPath: item.wtPath,
				reportPath: prReviewReportPath(item.pr.repo, item.number, runtime.now()),
			});
			cmdTargets.push({
				repo: item.pr.repo,
				...(item.number !== undefined ? { number: item.number } : {}),
				url: item.pr.url ?? "",
				branch: item.pr.branch,
				files: item.files,
				gate: item.gateText,
				diffPath,
			});
		}
		if (diffErrors.length > 0) {
			runtime.report(new Error(`条目 ${file} ${diffErrors.length} 条 PR diff 落盘失败（本轮剔除该 PR 下轮重试）：\n${diffErrors.join("\n")}`));
		}
		if (targets.length === 0) return false;
		const findingsPath = join(tmpDir, "findings.json");
		const cwd = stageCommandCwd(file);
		await configureRouterCwd(runtime, conversationId, cwd, ctx);
		const submission = await handle.submit(
			{
				type: "input",
				content: prReviewCommandInput(round, file, changeNameOf(record), entryTextOf(routerCwd, file), cmdTargets, findingsPath),
				requestId: `router:pr-review:${file}:${seq}:${round}`,
				whenBusy: "followUp",
			},
			ctx,
		);
		const settled = await submission.wait(ctx);
		await realignRouterCwd(runtime, conversationId, ctx);
		// findings 全文（D3 推导通道）：router 写 findingsPath（命令已给路径）；读不到退化仅 reason 并留痕注明
		const findings = readPrReviewFindings(findingsPath);
		const findingsReadNote = findings === undefined ? (existsSync(findingsPath) ? "文件存在但 JSON 非法或形状不符" : "router 未写 findings 文件") : undefined;
		const ruling = await rulingFromDoc(runtime, file, seq, ctx);
		if (ruling === undefined) {
			console.error(`[router] 条目 ${file} PR 审查命令运行后无合格裁决（doc 无本轮 ruling），分派保持 awaiting_merge、下一轮对账重试`);
			if ("answer" in settled) {
				runtime.report(new Error(`router 对条目 ${file} 的 PR 审查命令未提交合格裁决（doc 无本轮 ruling），不处置，留待下次唤醒重试${findingsReadNote === undefined ? "" : `；findings：${findingsReadNote}`}`));
			}
			return false;
		}
		if (ruling.decision === "ask_user") {
			// 按 D8 节奏留痕不处置（同归档「未提交合格裁决」口径——问题无人答，处置 = 周期重跑死循环）
			console.error(`[router] 条目 ${file} PR 审查裁决 ask_user，留痕不处置、下一轮对账重试：${ruling.question ?? ruling.reason}`);
			runtime.report(new Error(`条目 ${file} PR 审查裁决 ask_user（${ruling.question ?? ruling.reason}），PR 保持 open 下轮重试`));
			return false;
		}
		const reports = writeReviewReports(targets, {
			file,
			round,
			verdict: ruling.decision === "approve" ? "approve" : "reject",
			reason: ruling.reason,
			findings,
			findingsReadNote,
			now: () => runtime.now(),
		});
		if (!reports.ok) {
			runtime.report(new Error(`条目 ${file} 审查报告落盘失败（痕迹缺 reportPath 的极端态，下轮重审再产出）：\n${reports.errors.join("\n")}`));
		}
		if (ruling.decision === "reject") {
			await settleReject(runtime, round, file, seq, targets, ruling, findings, () => runtime.now(), ctx);
			return false;
		}
		return await settleApprove(runtime, round, file, seq, targets, ruling, findings, () => runtime.now(), ctx);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}
