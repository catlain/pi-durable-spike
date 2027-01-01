// PR 打回投递与清理重试（change durable-router-pr-gate 批 E §4.1 / §4.2；design D6 审查 M1 / D11；
// 从 router-pr-reconcile.ts 拆出——shepherd 200 行阈值：对账三态主流程留 reconcile 文件，收口侧动作在此）。
// rejectClosedPrToOwner：CLOSED 未合并打回的理由投回 owner——程序侧通知、非 router 裁决（形态同
// stage-gate-delivery.ts 的 missingChangeNotice：先投递后 commit，通知丢失会让 owner 无从补正、分派
// 永久卡 awaiting_merge；requestId 带轮次 + seq 防跨轮去重碰撞）。
// retryWorktreeCleanup：closed 且有未清理 worktrees[] 的分派补清（重试，design D11）——清理失败只写
// cleanupNote 不阻断（分派已 closed 释放名额），下一轮 gate 对账重试；成功清空 worktrees[] 与 cleanupNote。
// 纪律（Design Note §7「commit 回调内禁 api 级调用 / 禁 IO」）：投递在 commit 外；清理 IO（worktree
// remove / branch -D）在 commit 外先行完成；commit 内按 file + status 复核前置状态（重放 / 竞态安全）。
// 清理面经 router-pr-seams.ts 注入接缝（生产 = removeDispatchWorktrees，测试注入假面记录调用）。
import type { Context } from "@earendil-works/chord/context";
import type { DispatchRecord } from "./dispatch-record.ts";
import { dispatchIdOf } from "./dispatch-worktree.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import { removeDispatchWorktreesViaSeam } from "./router-pr-seams.ts";

/** 打回的理由投回 owner（程序侧通知，非 router 裁决；先投递后 commit 由调用方保证顺序）。 */
export async function rejectClosedPrToOwner(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	ctx: Context,
): Promise<void> {
	const owner = await runtime.conversation(record.ownerConversationId, ctx);
	if (owner === undefined) return;
	const urls = (record.prs ?? [])
		.filter((pr) => pr.state === "open")
		.map((pr) => pr.url ?? "")
		.join("、");
	await owner.submit(
		{
			type: "input",
			content: [
				`【程序侧通知 · 非 router 裁决】你对条目 ${file} 的 PR（${urls || "清单见分派记录"}）已被关闭（closed）且未合并。`,
				"分派已按打回重置：旧 PR 记录已清空（以 note 留痕），请补正后重新经 report_to_router 请示，重走「提交 → push → 提 PR」。",
			].join("\n"),
			requestId: `router:pr-closed:${file}:${record.reportSeq ?? 0}:${round}`,
			whenBusy: "followUp",
		},
		ctx,
	);
}

/**
 * 冲突告知投回 owner（change router-pr-conflict-reconcile 任务 2.3，design D2）：形态复用
 * rejectClosedPrToOwner（同一程序侧通知通道、同一「非 router 裁决」前缀、同一 requestId 命名法，换
 * `router:pr-conflict:` 轴）。冲突不改变任何状态——文案写明「由审查会话 rebase 解冲突，Router 不处理
 * （不 rebase、不打回）」。先投递后 commit 的顺序由调用方保证（任务 2.5：告知丢失 = owner 不知道要
 * rebase，分派永久卡 awaiting_merge）；同轮重放按 requestId 去重。
 */
export async function notifyConflictingPrs(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conflictUrls: readonly string[],
	ctx: Context,
): Promise<void> {
	const owner = await runtime.conversation(record.ownerConversationId, ctx);
	if (owner === undefined) return;
	await owner.submit(
		{
			type: "input",
			content: [
				`【程序侧通知 · 非 router 裁决】你对条目 ${file} 的以下 PR 与 base 分支存在合并冲突（CONFLICTING）：${conflictUrls.join("、")}`,
				"由审查会话 rebase 解冲突后 force-with-lease push，Router 不处理（不 rebase、不打回）。",
				"分派仍为 awaiting_merge、PR 仍为 open，解冲突后照常等用户合并。",
			].join("\n"),
			requestId: `router:pr-conflict:${file}:${record.reportSeq ?? 0}:${round}`,
			whenBusy: "followUp",
		},
		ctx,
	);
}

/** 打回重置（批 K 任务 10.2 ④ 改名，原 writeBackClosedDispatch——名字读作「写回 closed」，实际方向相反）：
 * 打回重置：清 prs / ruling，status 回 dispatched（note 留痕旧 prs[] 摘要）。reason 缺省空 = PR closed 路径
 * （批 E 现有文案）；传值 = 归档裁决未通过路径（design D9 补段：reject / ask_user 同形态打回，note 一并留痕
 * 理由）——两路共用同一写回，不复制第二份逻辑。 */
export async function resetDispatchFromAwaitingMerge(
	runtime: LoopRuntime,
	round: number,
	file: string,
	ctx: Context,
	reason = "",
): Promise<void> {
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_merge") return undefined;
			const summary = (current.prs ?? [])
				.map((pr) => `${pr.repo} ${pr.url ?? ""}（${pr.state}）`)
				.join("、");
			const why = reason === "" ? "PR 被关闭未合并" : `归档未通过：${reason}`;
			current.note = `${why}（打回重置，第 ${round} 轮）：旧 PR 记录 ${summary || "（空）"}；已通知 owner 补正后重新请示`;
			delete current.prs;
			delete current.ruling;
			current.status = "dispatched";
			return undefined;
		},
		ctx,
	);
}

/**
 * 单条 closed 分派的 worktree 清理与写回（批 G 6.2 同轮清理与下方 retryWorktreeCleanup 下一轮兜底的
 * 共用单源，design D11）：分派 closed 且 worktrees 非空 → removeDispatchWorktreesViaSeam → 成功清空
 * worktrees / cleanupNote、失败只写 cleanupNote（不改 closed——名额已释放，下一轮兜底重试）。IO（worktree
 * remove / branch -D）在 commit 外先行完成；commit 内按 file + status 复核（重放 / 竞态安全）。
 * 返回清理是否实际执行（分派不存在 / 非 closed / 无 worktrees 时 false——调用方可据此跳过）。
 */
export async function cleanupDispatchWorktreesOnce(runtime: LoopRuntime, file: string, ctx: Context): Promise<boolean> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const record = doc?.dispatches[file];
	if (record === undefined || record.status !== "closed") return false;
	const worktrees = record.worktrees ?? [];
	if (worktrees.length === 0) return false;
	const result = await removeDispatchWorktreesViaSeam(dispatchIdOf(file), worktrees);
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "closed") return undefined;
			if (result.ok) {
				delete current.worktrees;
				delete current.cleanupNote;
			} else {
				current.cleanupNote = result.text;
			}
			return undefined;
		},
		ctx,
	);
	return true;
}

/**
 * closed 分派的 worktree 清理重试（4.2 后半，design D11）：逐条调 cleanupDispatchWorktreesOnce
 * （单源）；清理失败只写 cleanupNote 不阻断（分派已 closed 释放名额），下一轮 gate 对账对本函数重试。
 */
export async function retryWorktreeCleanup(runtime: LoopRuntime, ctx: Context): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const pending = Object.entries(doc?.dispatches ?? {}).filter(
		([, record]) => record.status === "closed" && (record.worktrees?.length ?? 0) > 0,
	);
	for (const [file] of pending) {
		await cleanupDispatchWorktreesOnce(runtime, file, ctx);
	}
}
