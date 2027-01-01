// PR 状态对账（change durable-router-pr-gate 批 E §4.1 / §4.2；design D7 / D13 / D6 审查 M1 / D11）。
// reconcilePrStates（gate 相位开头调用，realignRouterCwd 之后、awaiting_gate 筛选之前）：对
// status === "awaiting_merge" 分派的 prs[] 中 state === "open" 的 PR 逐条 `gh pr view <url> --json
// state,mergedAt,mergeCommit`（带超时）三态幂等——OPEN 保持不动；MERGED 记 mergedAt / mergeCommit 且
// 合并树先登记进内容门台账（fetch origin + rev-parse 解析纯树 OID + 台账 CLI register，design D13；登记
// 失败留痕、PR 保持 open 下一轮重试——merged 但未登记不进后续处置）；CLOSED 未合并按打回重置（审查 M1：
// note 留痕旧 prs[] 摘要 → 清空 prs[] → 分派回 dispatched + 理由投回 owner，先投递后 commit——投递与
// 打回写回在 router-pr-reset.ts）。
// gh 报错只留痕不改状态、下一轮重试（不静默判 merged）。全部 PR merged 时停在「状态已更新 + 台账已登记」，
// 归档 / 收口处置由批 F §5（maybeStartArchiveFlow）/ 批 G §6（maybeCloseMergedDispatch）在写回 commit 之后
// 接续（见 reconcileOneDispatch 尾部两处接点注释）。
// 纪律（Design Note §7「commit 回调内禁 api 级调用 / 禁 IO」）：gh / fetch / 台账全部 IO 在 durable
// commit 之外先行完成；commit 内按 file + status 复核前置状态（重放 / 竞态安全）。注入接缝（gh pr view /
// git fetch / 台账 CLI）在 router-pr-seams.ts（生产 = 真实调用，测试注入假实现记录入参）。
import type { Context } from "@earendil-works/chord/context";
import type { DispatchRecord, PrRecord } from "./dispatch-record.ts";
import { maybeStartArchiveFlow } from "./router-archive-gate.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import { registerLedgerEntry, reconcileGitRun, viewPr, type PrViewPayload } from "./router-pr-seams.ts";
import { GH_TIMEOUT_MS } from "./router-pr-types.ts";
import { notifyConflictingPrs, rejectClosedPrToOwner, resetDispatchFromAwaitingMerge } from "./router-pr-reset.ts";
import { maybeCloseMergedDispatch } from "./router-close-merged.ts";
import { describeError, WORKTREE_TIMEOUT_MS } from "./worktree-git.ts";

/**
 * gate 相位开头的 PR 状态对账（4.1 / 4.2，design D7）：逐条 awaiting_merge 分派对账（IO 先行、写回在
 * 各自 commit 内）；提前唤醒（POST /api/pr-check 投 PrCheck 信号）的轮转直入 gate 先对账、再处理请示
 * （router-gate.ts 接线顺序保证）。无 awaiting_merge 分派 = 零 IO 直接返回（夹具与既有链路零开销）。
 */
export async function reconcilePrStates(runtime: LoopRuntime, round: number, ctx: Context): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const pending = Object.entries(doc?.dispatches ?? {}).filter(([, record]) => record.status === "awaiting_merge");
	for (const [file, record] of pending) {
		await reconcileOneDispatch(runtime, round, file, record, ctx);
	}
}

/** 单条分派对账（三态分流 + 写回；口径见文件头）。 */
async function reconcileOneDispatch(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	ctx: Context,
): Promise<void> {
	const prs = record.prs ?? [];
	const open = prs.filter((pr) => pr.state === "open" && typeof pr.url === "string" && pr.url !== "");
	// 无 open PR（全部已终态或空清单）：全 merged 的重试路径也进归档判定（批 F §5 接线；崩溃重放兜底——
	// 上一轮写回已落盘但归档流程未跑完时，本轮从这里继续，幂等判定在 maybeStartArchiveFlow 内部）
	if (open.length === 0) {
		await maybeStartArchiveFlow(runtime, round, file, ctx);
		// 批 G §6 重放兜底接线：归档流程早退（archive 已存在 / 非 change route）后收口判定照走——
		// 写回已落盘但收口未跑完的崩溃窗口从这里继续（isCloseReady 幂等）
		await maybeCloseMergedDispatch(runtime, file, ctx);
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
				const { conflict: _dropped, ...rest } = pr; // 转 merged 清掉冲突留痕键（任务 2.4）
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
	if (merged.length === 0 && conflicting.length === 0 && toldUrls === "") return;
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
	// 批 F §5 接线点（design D9）：写回落定「工作 PR 全 merged」后触发合并后归档——归档流程内部
	// re-snapshot 判定 route / archive 幂等 / 分层（quick_fix 与 archive PR 已存在的分派不进，收口归批 G）。
	// 选写回 commit 后而非写回前：doc 落盘 merged 状态后归档流程读到的才是终态（先归档后写回会读到旧 prs）；
	// 崩溃重放安全——写回已落盘时重放从判定的幂等分支走（分支已存在 → switch 不带 -c；PR 已在 → 复用 URL）。
	await maybeStartArchiveFlow(runtime, round, file, ctx);
	// 批 G §6 接线点（design D11）：归档流程对 quick_fix / archive PR 已存在的分派早退 return——收口判定
	// 紧随其后（isCloseReady 幂等：change 尚无 archive 记录时不停在收口、由归档流程先提出 archive PR；
	// quick_fix 全 merged 在这里直接收口——6.3 与 change route 的差别仅此一处）。选在 maybeStartArchiveFlow
	// 之后：同轮先归档（提 archive PR）再判收口，判定读到的是含 archive 记录的终态 prs。
	await maybeCloseMergedDispatch(runtime, file, ctx);
}

/** 冲突集合比较键（任务 2.2）：URL 去排序后拼接——集合等价性比较用，不落盘。 */
function urlsKey(urls: readonly (string | undefined)[]): string {
	return urls
		.filter((url): url is string => typeof url === "string" && url !== "")
		.sort()
		.join("\n");
}

/**
 * merged → 合并树台账登记（design D13）：`git fetch origin`（在 PR 的主检出侧 repoRoot 执行）→
 * `git rev-parse <mergeCommit>^{tree}` 解析纯树 OID（台账 CLI 只收 40/64 位小写 hex，不收 revspec）→
 * `register <treeOid>`（登记仓 = repoRoot：岛仓 PR 登记岛仓台账、外层仓 PR 登记外层仓台账）。
 * 任一步失败返回 ok=false 全文留痕（调用方归入 failures，PR 保持 open 下一轮重试）。
 */
async function registerMergedTree(
	payload: PrViewPayload,
	repoRoot: string,
): Promise<{ ok: true; treeOid: string } | { ok: false; text: string }> {
	const commitOid = payload.mergeCommit?.oid;
	if (typeof commitOid !== "string" || commitOid === "") {
		return { ok: false, text: "gh pr view 未回 mergeCommit.oid，无法登记合并树（下一轮重试）" };
	}
	try {
		await reconcileGitRun(["fetch", "origin"], repoRoot, WORKTREE_TIMEOUT_MS);
		const { stdout } = await reconcileGitRun(["rev-parse", `${commitOid}^{tree}`], repoRoot, WORKTREE_TIMEOUT_MS);
		const treeOid = stdout.trim();
		const ledger = await registerLedgerEntry(treeOid, repoRoot);
		if (!ledger.ok) return { ok: false, text: `台账登记失败（下一轮重试）：${ledger.text}` };
		return { ok: true, treeOid };
	} catch (error) {
		return { ok: false, text: `fetch / rev-parse 失败（下一轮重试）：${describeError(error)}` };
	}
}
