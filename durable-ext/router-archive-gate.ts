// 合并后归档流程（change durable-router-pr-gate 批 F §5.1–§5.3，design D9；D4 / D6 / D7 / D13）。
// 触发点：reconcileOneDispatch 的写回 commit 之后（router-pr-reconcile.ts 接线）——写回落定「工作 PR 全
// merged」后才判定触发，归档流程内部 re-snapshot 分层（任务书约束边界 4）：
//   work PR 全 merged && prs[] 无 archive 记录 && route === "change" → 归档流程（本批）；
//   prs[] 已有 archive 记录 → 不重复触发（幂等；archive PR 状态推进仍由对账主循环处理——对账不区分
//   phase）；archive PR 全 merged 或 archiveDirect 直推成功后的收口归批 G §6（本批停在这里）；
//   route !== "change"（quick_fix / 未注明）→ 不进归档，停在接点等批 G 收口。
// 流程（design D9）：归档检出（router-archive-git.ts，fetch + 切 workbench/<dispatch-id>-archive）→
// router cwd configure 到归档检出根（= stageCommandCwd(file) 同值，D9 复用同一 worktree）提交
// /opsx-archive <change> 展开文本 → 裁决仍走 submit_ruling（validateRuling 的 awaiting_merge 归档分支；
// rulingFromDoc 的 seq / round 锚定不变）：
//   approve → archiveDirect（doc 开关，缺省 false）？直推默认分支（成功 = 视同归档 PR merged，prs[] 增
//   phase archive / state merged 记录、note 留痕直推；push 被拒 = 归档失败留痕 + 投回 router，同 reroute
//   形态）：push 归档分支 + gh pr create（复用批 C pushAndCreatePrs，phase archive）→ prs[] 增 archive
//   open 记录 → 仍 awaiting_merge；
//   reject → `router:archive-rejected:<file>:<seq>:<round>` 投回 owner（router-archive-delivery.ts），M1 打回
//   重置（design D9 补段）：note 留痕旧 prs[]（含已 merged work 记录）与理由 → 清 prs[] → 分派回
//   dispatched——owner 在 awaiting_merge 拒收请示、补正产物不在归档 commit 里（随 worktree 清理丢失）；
//   owner 补正 → 重新 stage_done(apply) → verify → 新 work PR merged → 归档重触发；
//   ask_user → 同 reject 打回（reason 带 question——router 已给判，留痕重试 = 周期性重跑归档死循环）；
//   未提交合格裁决 → console.error + runtime.report 留痕（不 markAttempted——它锚定 owner
//   请示的 seq，归档不是请示，写它会误清 sleeping signals 的请示键），下一轮对账重试——没拿到结论
//   不是 router 的判断，不打回。
// requestId 契约：归档命令 `router:archive:<file>:<seq>:<round>`、归档失败 `router:archive-failed:<file>:
// <seq>:<round>`、reject 打回 `router:archive-rejected:<file>:<seq>:<round>`——均带轮次（重试是新一次 run
// 不被去重拿回旧结论，同 requestRuling 理由）。
// 纪律（Design Note §7「commit 回调内禁 IO」）：归档检出 / push / gh 全部 IO 在 commit 外先行完成；
// 写回在同一 commit 复核前置状态（重放 / 竞态安全）。git / gh 执行面全部经 router-pr-seams.ts 注入接缝
// （git 复用 setReconcileGit 同款 reconcileGitRun，不建第二套机制；gh pr create / edit 用同形态新增的
// setArchiveGh）；测试绝不真实 push / gh、绝不触碰真实 ~/.pi/agent.worktrees。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { DispatchRecord, PrRecord, WorktreeRecord } from "./dispatch-record.ts";
import { configureRouterCwd, realignRouterCwd, stageCommandCwd } from "./router-cwd.ts";
import { dispatchIdOf } from "./dispatch-worktree.ts";
import { dispatchWorktreeRoot, OUTER_REPO_SLUG } from "./paths.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import { rulingFromDoc } from "./router-gate-resolve.ts";
import { pushAndCreatePrs } from "./router-pr.ts";
import { archiveGhRun, reconcileGitRun } from "./router-pr-seams.ts";
import type { PrBodyContext, PrTarget } from "./router-pr-types.ts";
import { GH_TIMEOUT_MS } from "./router-pr-types.ts";
import { archiveCommandInput, changeNameOf } from "./stage-command-input.ts";
import { expandCommand } from "./prompt-templates.ts";
import { WORKTREE_TIMEOUT_MS, samePath } from "./worktree-git.ts";
import { archiveBranchOf, prepareArchiveCheckout, pushArchiveDirect } from "./router-archive-git.ts";
import { archiveRejectToOwner, commitArchiveRecord, rerouteArchiveFailure } from "./router-archive-delivery.ts";

/**
 * 归档触发判定 + 流程入口（接线点见文件头）：工作 PR 全 merged 且无 archive 记录且 route === "change"
 * 才触发；分层判定让「archive PR 已存在」的分派自然停在本批边界（收口归批 G）。
 */
export async function maybeStartArchiveFlow(runtime: LoopRuntime, round: number, file: string, ctx: Context): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const record = doc?.dispatches[file];
	if (record === undefined || record.status !== "awaiting_merge") return;
	const prs = record.prs ?? [];
	if (prs.length === 0 || prs.some((pr) => pr.state !== "merged")) return; // 未全 merged（对账主循环推进中）
	if (prs.some((pr) => pr.phase === "archive")) return; // 归档 PR 已存在（幂等）——等批 G 收口
	if (record.route !== "change") return; // quick_fix / 未注明 route 不进归档（spec「合并后归档与收口」）
	await runArchiveFlow(runtime, round, file, record, doc?.routerConversationId, doc?.archiveDirect === true, ctx);
}

/**
 * 提交归档命令并等结算（形态同 router-stage-gate.ts requestStageRuling：configure → submit → wait → 校回；
 * 不抽共用——两处的 cwd 语义 / requestId / 输入组装各有语境，抽公共需把 stage 版全参数化，stage 文件已
 * 近 shepherd 阈值，改动风险大于 ~25 行同形实现）。
 */
async function requestArchiveRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	change: string,
	conversationId: ConversationId,
	ctx: Context,
): Promise<boolean> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle === undefined) return false;
	const archiveCwd = stageCommandCwd(file);
	await configureRouterCwd(runtime, conversationId, archiveCwd, ctx);
	const submission = await handle.submit(
		{
			type: "input",
			content: archiveCommandInput(round, file, change, expandCommand(`/opsx-archive ${change}`, archiveCwd)),
			requestId: `router:archive:${file}:${seq}:${round}`,
			whenBusy: "followUp",
		},
		ctx,
	);
	const settled = await submission.wait(ctx);
	// 该轮 run 结算后校回（幂等；崩溃遗留另在 gate 相位开头与入睡前兜底）
	await realignRouterCwd(runtime, conversationId, ctx);
	return "answer" in settled;
}

/** 单条分派的归档流程（文件头流程图；IO 在 commit 外、写回在同一 commit 复核前置状态）。 */
async function runArchiveFlow(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conversationId: ConversationId | undefined,
	archiveDirect: boolean,
	ctx: Context,
): Promise<void> {
	const seq = record.reportSeq;
	const dispatchId = dispatchIdOf(file);
	// 外层仓那条的判定（WorktreeRecord 无类型字段）：path = dispatchWorktreeRoot(dispatchId)（design D2
	// 检出约定；repoSlug 与真实 WORKTREE_ROOT 派生比对，测试夹具用同一派生值，无 IO）
	const agentWt = record.worktrees?.find((wt) => samePath(wt.path, dispatchWorktreeRoot(dispatchId)));
	const change = changeNameOf(record);
	if (seq === undefined || agentWt === undefined || conversationId === undefined || change === undefined) {
		// 极端态（无请示序号 / 无外层仓检出记录 / change 名缺失 / router 会话未接线）：留痕、分派不动，
		// 下一轮对账重试（不抛——分派保持 awaiting_merge 是重试的前提）
		const why = seq === undefined ? "无请示序号" : agentWt === undefined ? "无外层仓检出记录" : change === undefined ? "无 change 名" : "router 会话未接线";
		console.error(`[router] 条目 ${file} 合并后归档无法触发（${why}），分派保持 awaiting_merge、下一轮对账重试`);
		runtime.report(new Error(`条目 ${file} 合并后归档无法触发（${why}），下一轮对账重试`));
		return;
	}
	const archiveBranch = archiveBranchOf(dispatchIdOf(file));
	const prepared = await prepareArchiveCheckout(agentWt, archiveBranch);
	if (!prepared.ok) {
		console.error(`[router] 条目 ${file} 归档检出失败（保持 awaiting_merge，下一轮对账重试）：\n${prepared.text}`);
		runtime.report(new Error(`条目 ${file} 归档检出失败（fetch / switch），下一轮对账重试`));
		return;
	}
	const answered = await requestArchiveRuling(runtime, round, file, seq, change, conversationId, ctx);
	const ruling = await rulingFromDoc(runtime, file, seq, ctx);
	if (ruling === undefined) {
		// 未提交合格裁决 / ask_user 同款留痕（design D17 reportMissingRuling 口径；不 markAttempted——
		// 归档不是 owner 请示，写它会误清请示的 sleeping signals 键）
		console.error(`[router] 条目 ${file} 归档命令运行后无合格裁决（doc 无本轮 ruling），分派保持 awaiting_merge、下一轮对账重试`);
		if (answered) {
			runtime.report(new Error(`router 对条目 ${file} 的归档命令未提交合格裁决（doc 无本轮 ruling），不处置，留待下次唤醒重试`));
		}
		return;
	}
	if (ruling.decision === "reject") {
		await archiveRejectToOwner(runtime, round, file, seq, record, ruling.reason, ctx);
		return;
	}
	if (ruling.decision !== "approve") {
		// ask_user：router 判不了需用户裁决——按 D9 补段同 reject 打回重置（留痕重试 = 周期性重跑归档
		// + 一次裁决的死循环，问题无人答）；reason 带 question 让 owner / 用户看到问题本身（validateRuling
		// 的 ask_user 分支保证 question 非空，?? 兑底取 reason）
		await archiveRejectToOwner(runtime, round, file, seq, record, `router 判不了需用户裁决：${ruling.question ?? ruling.reason}`, ctx);
		return;
	}
	if (archiveDirect) {
		// 5.3 直推默认分支（bypass；push 被拒 = 归档失败留痕 + 投回 router，同 reroute 形态）
		const pushed = await pushArchiveDirect(agentWt, prepared.defaultBranch);
		if (!pushed.ok) {
			await rerouteArchiveFailure(runtime, round, file, seq, conversationId, pushed.text, ctx);
			return;
		}
		const direct: PrRecord = {
			repo: OUTER_REPO_SLUG,
			repoRoot: agentWt.repoRoot,
			branch: archiveBranch,
			phase: "archive",
			state: "merged",
			note: `archiveDirect 直推默认分支成功（第 ${round} 轮），视同归档 PR merged`,
		};
		await commitArchiveRecord(runtime, file, seq, `归档命令已通过且直推成功（第 ${round} 轮，archiveDirect）：${ruling.reason}`, [direct], ctx);
		return;
	}
	// 缺省：push 归档分支 + gh pr create（复用批 C pushAndCreatePrs，phase archive；单仓单 PR，互引为空；
	// existing 只看 archive 记录——重试幂等：已创建过则复用 URL 跳过 create）
	const target: PrTarget = { wtPath: agentWt.path, repoRoot: agentWt.repoRoot, branch: archiveBranch, slug: OUTER_REPO_SLUG };
	const body: PrBodyContext = { entryName: file, route: record.route, changeName: change, message: `opsx(archive): change ${change} 归档（合并后归档 PR）` };
	const result = await pushAndCreatePrs(
		[target],
		body,
		{
			phase: "archive",
			runGit: (args, cwd, timeoutMs) => reconcileGitRun(args, cwd, timeoutMs),
			runGh: archiveGhRun,
			gitTimeoutMs: WORKTREE_TIMEOUT_MS,
			ghTimeoutMs: GH_TIMEOUT_MS,
		},
		(record.prs ?? []).filter((pr) => pr.phase === "archive"),
	);
	if (!result.ok) {
		await rerouteArchiveFailure(runtime, round, file, seq, conversationId, result.text, ctx);
		return;
	}
	await commitArchiveRecord(runtime, file, seq, `归档命令已通过（第 ${round} 轮）：${ruling.reason}；归档 PR 已提，等待用户合并`, result.prs as PrRecord[], ctx);
}
