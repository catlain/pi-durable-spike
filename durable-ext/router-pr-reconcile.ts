// PR 状态对账（change durable-router-pr-gate 批 E §4.1 / §4.2；design D7 / D13 / D6 审查 M1 / D11）。
// 【对账前置：条目已 closed → 按已由他方清偿收口】（change fix-router-reconcile-doc-close-gaps 1.1–1.5，design D1 / D2；
// 与 spec delta 同源措辞）：对账对象 = **在途四态**分派（dispatched / awaiting_gate / needs_user / awaiting_merge），
// closed 仍在筛选处排除（零开销早退、天然幂等）；单条判定 = reconcileOneDispatch 首行的 settleClosedEntryDispatch
// （router-reconcile-closed.ts）：readEntryStatus(doc?.cwd ?? DEFAULT_ROUTER_CWD, file) === "closed" → 核销
// （closeDispatchedEntry + describeCloseOutcomes）→ 同一 commit 置 closed + closeNote「已由他方清偿（条目已 closed，
// 第 N 轮对账收口）——…」→ 同轮 cleanupDispatchWorktreesOnce。不打回、不投冲突告知、不发起 `gh pr view`、
// 跳过归档（不调 postMergeWiring / maybeStartArchiveFlow）、幂等（重放按 status 复核早退）、同轮清理。**本条优先于
// 下方既有「状态对账（低频轮询兜底）」条目的 awaiting_merge 单态筛选口径与「closed 未合并按打回处置」条款**。
// reconcilePrStates（gate 相位开头调用，realignRouterCwd 之后、awaiting_gate 筛选之前）：对
// 在途四态（见上）分派的 prs[] 中 state === "open" 的 PR 逐条 `gh pr view <url> --json
// state,mergedAt,mergeCommit`（带超时）三态幂等——OPEN 保持不动；MERGED 记 mergedAt / mergeCommit 且
// 合并树先登记进内容门台账（fetch origin + rev-parse 解析纯树 OID + 台账 CLI register，design D13；登记
// 失败留痕、PR 保持 open 下一轮重试——merged 但未登记不进后续处置）；CLOSED 未合并按打回重置（审查 M1：
// note 留痕旧 prs[] 摘要 → 清空 prs[] → 分派回 dispatched + 理由投回 owner，先投递后 commit——投递与
// 打回写回在 router-pr-reset.ts）。
// gh 报错只留痕不改状态、下一轮重试（不静默判 merged）。全部 PR merged 时停在「状态已更新 + 台账已登记」，
// 归档 / 收口处置由批 F §5（maybeStartArchiveFlow）/ 批 G §6（maybeCloseMergedDispatch）在写回 commit 之后
// 接续（见 reconcileOneDispatch 尾部两处接点注释）。
// 批 D2（change durable-pr-review-gate 任务 4.3，design D8）接线：写回 commit 后、归档接线之前接 PR 审查
// 相位（maybeStartPrReview）；返回「有合并成功」时同轮复调 reconcilePrStates（信号形态——翻 merged + 台账
// + 写回单源在对账；第二轮审查因已有 review 痕迹幂等早退，递归一次即止；depth 上限护栏防无限递归）。
// OPEN 且无状态变化的待审场景（审查触发的主场景）不早退——早退条件加「且无待审 PR」。
// 纪律（Design Note §7「commit 回调内禁 api 级调用 / 禁 IO」）：gh / fetch / 台账全部 IO 在 durable
// commit 之外先行完成；commit 内按 file + status 复核前置状态（重放 / 竞态安全）。注入接缝（gh pr view /
// git fetch / 台账 CLI）在 router-pr-seams.ts（生产 = 真实调用，测试注入假实现记录入参）。
import type { Context } from "@earendil-works/chord/context";
import type { DispatchRecord, PrRecord } from "./dispatch-record.ts";
import { maybeStartArchiveFlow } from "./router-archive-gate.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import { viewPr, type PrViewPayload } from "./router-pr-seams.ts";
import { registerMergedTree } from "./router-pr-merged-tree.ts";
import { pendingReviewPrs } from "./router-pr-review-prepare.ts";
import { maybeStartPrReview } from "./router-pr-review-gate.ts";
import { GH_TIMEOUT_MS } from "./router-pr-types.ts";
import { notifyConflictingPrs, rejectClosedPrToOwner, resetDispatchFromAwaitingMerge } from "./router-pr-reset.ts";
import { maybeCloseMergedDispatch } from "./router-close-merged.ts";
import { settleClosedEntryDispatch } from "./router-reconcile-closed.ts";
import { describeError } from "./worktree-git.ts";

/** 复调深度上限（design D8 护栏：正常链路第一轮复调后审查幂等早退即止；2 留跨分派余量）。 */
const REVIEW_RECONCILE_DEPTH_MAX = 2;

/**
 * gate 相位开头的 PR 状态对账（4.1 / 4.2，design D7）：对象 = 在途四态分派（dispatched / awaiting_gate / needs_user /
 * awaiting_merge，closed 不筛选；口径见文件头）；逐条对账（IO 先行、写回在各自 commit 内）；提前唤醒（POST
 * /api/pr-check 投 PrCheck 信号）直入 gate 先对账再处理请示（router-gate.ts）。无在途分派 = 零 IO 返回。
 */
export async function reconcilePrStates(runtime: LoopRuntime, round: number, ctx: Context, depth = 0): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const pending = Object.entries(doc?.dispatches ?? {}).filter(([, record]) => record.status !== "closed");
	for (const [file, record] of pending) {
		await reconcileOneDispatch(runtime, round, file, record, ctx, depth);
	}
}

/** 单条分派对账（三态分流 + 写回；口径见文件头）。depth = 审查推动合并的复调代数（护栏见文件头）。 */
async function reconcileOneDispatch(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	ctx: Context,
	depth: number,
): Promise<void> {
	// 对账前置：条目已 closed → 按「已由他方清偿」收口并 return（不打回、不告知、不 gh pr view、跳过归档）
	if (await settleClosedEntryDispatch(runtime, round, file, ctx)) return;
	const prs = record.prs ?? [];
	const open = prs.filter((pr) => pr.state === "open" && typeof pr.url === "string" && pr.url !== "");
	// 无 open PR（全部已终态或空清单）：全 merged 的重试路径也进归档判定（批 F §5 接线；崩溃重放兜底——
	// 上一轮写回已落盘但归档流程未跑完时，本轮从这里继续，幂等判定在 maybeStartArchiveFlow 内部）
	if (open.length === 0) {
		// 批 D2 接线（同主路径形态）：兜底场景全部 PR 已终态、审查必幂等早退（无 open 待审）——接线保持
		// 「审查在归档之前」的单一顺序口径
		await postMergeWiring(runtime, round, file, ctx, depth);
		return;
	}
	const merged: PrRecord[] = [];
	const failures: string[] = [];
	const conflicting: PrRecord[] = [];
	let closedUnmerged = false;
	for (const pr of open) {
		try {
			const { stdout } = await viewPr(
				["pr", "view", pr.url!, "--json", "state,mergedAt,mergeCommit,mergeable"],
				pr.repoRoot,
				GH_TIMEOUT_MS,
			);
			const payload = JSON.parse(stdout) as PrViewPayload;
			if (payload.state === "OPEN") {
				// open 保持不动；仅 mergeable === "CONFLICTING" 时收进冲突集合留痕 + 告知（任务 2.1 / design
				// D1）——不改任何状态；UNKNOWN / MERGEABLE / 缺失一律按非冲突处理
				if (payload.mergeable === "CONFLICTING") conflicting.push(pr);
				continue;
			}
			if (payload.state === "MERGED") {
				// merged → 先 fetch + 台账登记合并树（design D13，审查 B1）；登记失败 PR 保持 open 下一轮重试
				const outcome = await registerMergedTree(payload, pr.repoRoot);
				if (!outcome.ok) {
					failures.push(`${pr.url}: ${outcome.text}`);
					continue;
				}
				// 转 merged 清掉冲突留痕键（任务 2.4）与审查痕迹键（批 D2 任务 4.3：对账写回 PR 转 merged 时
				// 删 review——与 conflict 清键同段同 commit，design D3）
				const { conflict: _dropped, review: _droppedReview, ...rest } = pr;
				merged.push({
					...rest,
					state: "merged",
					...(payload.mergedAt ? { mergedAt: payload.mergedAt } : {}),
					mergeCommit: payload.mergeCommit?.oid ?? "",
				});
				continue;
			}
			if (payload.state === "CLOSED") {
				closedUnmerged = true; // 关闭未合并（gh 对 merged PR 返回 MERGED）→ 打回重置（审查 M1）
				continue;
			}
			failures.push(`${pr.url}: gh pr view 返回未知 state「${String(payload.state)}」（按不变处理）`);
		} catch (error) {
			// gh 报错只留痕不改状态、下一轮重试（design D7；不静默判 merged）
			failures.push(`${pr.url}: ${describeError(error)}`);
		}
	}
	if (failures.length > 0) {
		console.error(`[router] 条目 ${file} PR 状态对账未完成（保持原状，下一轮重试）：\n${failures.join("\n")}`);
		runtime.report(new Error(`条目 ${file} PR 对账 ${failures.length} 条未完成（gh 报错或台账登记失败），PR 状态不变、下一轮重试`));
	}
	if (closedUnmerged) {
		// 打回重置（design D6 审查 M1）：先投递后 commit（通知丢失会让 owner 无从补正、分派永久卡
		// awaiting_merge）；commit 内按 status 复核，打回覆盖本轮 merged 写回（顺序在先的登记不回滚——
		// 台账 append-only 的防御动作，与 PR 后续存亡无关）
		await rejectClosedPrToOwner(runtime, round, file, record, ctx);
		await resetDispatchFromAwaitingMerge(runtime, round, file, ctx);
		return;
	}
	// 冲突集合变化判据（任务 2.2 / design D3）：本轮 CONFLICTING 的 URL 集合 vs 上轮已告知集合（写回前
	// 各 PR 上 conflict === true 的 URL）——排序后拼接做纯数据比较；集合未变则不重复投递。
	const conflictUrls = urlsKey(conflicting.map((pr) => pr.url));
	const toldUrls = urlsKey(prs.filter((pr) => pr.conflict === true).map((pr) => pr.url));
	const conflictUrlsChanged = conflictUrls !== toldUrls;
	// 冲突解除的轮次也要写回（任务 2.2 后半 + 2.4）：toldUrls 非空 = 上轮已告知过冲突，本轮不再冲突
	// 也得跑 commit 把那批 conflict 键清掉（否则旧冲突被当成活跃，下次集合比较会错位）
	// 批 D2：OPEN 且无状态变化的待审场景（审查触发主场景）不在此早退——进写回（无变化幂等）与尾部审查接线
	const reviewPending = pendingReviewPrs(record).length > 0;
	if (merged.length === 0 && conflicting.length === 0 && toldUrls === "" && !reviewPending) return;
	// 投递在 commit 之前（任务 2.5 / design D2：告知丢失 = owner 不知道要 rebase；同轮重放按 requestId
	// router:pr-conflict:<file>:<seq>:<round> 去重，被拒不穿失败）
	if (conflictUrlsChanged && conflicting.length > 0) {
		await notifyConflictingPrs(
			runtime,
			round,
			file,
			record,
			conflicting.map((pr) => pr.url ?? ""),
			ctx,
		);
	}
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_merge") return undefined;
			// 按 url 合并写回（既有非 open 记录原样保留）；全部 PR merged 时停在状态已更新 + 台账已登记——
			// 「prs[] 全 merged」的归档 / 收口处置由批 F §5（change）/ 批 G §6（quick_fix）在此接续。
			// 冲突现值同一次 commit 写回（任务 2.4）：冲突的标 conflict: true、不再冲突的删掉该键
			// （strict JSON 条件展开）；merged 记录已在上面清键。
			current.prs = (current.prs ?? []).map((pr) => {
				const m = merged.find((candidate) => candidate.url === pr.url);
				if (m !== undefined) return m;
				if (pr.state !== "open") return pr;
				const isConflicting = conflicting.some((candidate) => candidate.url === pr.url);
				const { conflict: _dropped, ...rest } = pr;
				return isConflicting ? { ...rest, conflict: true as const } : rest;
			});
			return undefined;
		},
		ctx,
	);
	await postMergeWiring(runtime, round, file, ctx, depth);
}

/**
 * 写回 commit 后的合并后处置接线（批 F §5 / 批 G §6 / 批 D2 任务 4.3）：PR 审查相位（maybeStartPrReview，
 * design D1/D8——与归档同构的写回后触发、内部幂等）→ 返回「有合并成功」时同轮复调 reconcilePrStates
 * （信号形态：翻 merged 归对账 MERGED 分支含 D13 台账登记，见 router-pr-review-gate.ts 文件头；第二轮
 * 审查因已有 review 痕迹幂等早退、递归一次即止；depth 达上限护栏留痕不复调）→ 批 F §5 归档接线（归档流程
 * re-snapshot 判 route / archive 幂等 / 分层）→ 批 G §6 收口接线（isCloseReady 幂等；quick_fix 全 merged
 * 在这里直接收口）。全部在写回 commit 之后：doc 落盘终态后流程读到的才是终态；崩溃重放安全（各流程
 * 内部幂等分支复走）。
 */
async function postMergeWiring(runtime: LoopRuntime, round: number, file: string, ctx: Context, depth: number): Promise<void> {
	if (depth >= REVIEW_RECONCILE_DEPTH_MAX) {
		runtime.report(new Error(`条目 ${file} PR 审查复调深度达上限（${REVIEW_RECONCILE_DEPTH_MAX}），本轮不再复调（下一轮对账接管）`));
	} else if (await maybeStartPrReview(runtime, round, file, ctx)) {
		await reconcilePrStates(runtime, round, ctx, depth + 1);
	}
	await maybeStartArchiveFlow(runtime, round, file, ctx);
	await maybeCloseMergedDispatch(runtime, file, ctx);
}

/** 冲突集合比较键（任务 2.2）：URL 去排序后拼接——集合等价性比较用，不落盘。 */
function urlsKey(urls: readonly (string | undefined)[]): string {
	return urls
		.filter((url): url is string => typeof url === "string" && url !== "")
		.sort()
		.join("\n");
}
