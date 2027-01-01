// 归档裁决的投递与写回（change durable-router-pr-gate 批 F §5.2 / §5.3，design D9；从
// router-archive-gate.ts 拆出——shepherd 行数阈值：流程编排归 router-archive-gate.ts，处置侧动作归本文件，
// 同批 E router-pr-reset.ts 的拆分先例）。
// - archiveRejectToOwner：reject 打回（M1 形态，design D9 补段）——requestId `router:archive-rejected:<file>:<seq>:<round>`
//   独立键（沿用批 D 删版口径：verify 的告知已占用 `router:ruling:<file>:<seq>`，同键二次投递会被会话级
//   requestId 去重吞掉）；理由投回 owner + 复用 resetDispatchFromAwaitingMerge 写回：note 留痕旧 prs[]（含已
//   merged 的 work 记录）与理由 → 清 prs[] → 清 ruling → 分派回 dispatched。不打「保持 awaiting_merge 等
//   重试」：owner 在 awaiting_merge 拒收请示，且 owner 补正产物（如 Design Note 足迹）不在归档 commit
//   里（close.py 只 commit change 目录移动 + spec sync），留在 worktree 会在归档 PR 合并后被清理丢失；
//   owner 补正 → 重新 stage_done(apply) → verify → 新 work PR merged → 归档重触发。
// - rerouteArchiveFailure：归档产物推送失败（直推被拒 / push + 提 PR 失败）——失败全文投回 router 会话
//   （`router:archive-failed:<file>:<seq>:<round>`，同 reroute 形态带轮次：重试是新 run 不被去重拿回旧结论）。
// - commitArchiveRecord：approve 处置的写回——prs[] 增 archive 记录（archiveDirect 直推 = state merged +
//   note 留痕；缺省 = pushAndCreatePrs 产出的 open 记录）+ 清空 ruling（防陈旧裁决重放，design D17）+
//   note 留痕；status 保持 awaiting_merge（归档 PR merged 后的收口归批 G §6，本批不留半截 close）。
// 先投递后 commit（投递后 commit 前崩溃 → 重放再投被同 requestId 去重兜底；commit 内按 file + status +
// reportSeq 复核前置状态，重放 / 竞态下不把处置写到已变化的分派上）。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { DispatchRecord, PrRecord } from "./dispatch-record.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import { resetDispatchFromAwaitingMerge } from "./router-pr-reset.ts";

/** 归档裁决 reject 的打回（M1 形态）：理由投回 owner + 同一 commit 经 resetDispatchFromAwaitingMerge 打回重置
 * （note 留痕旧 prs[] 与理由 → 清 prs[] / ruling → 分派回 dispatched）。 */
export async function archiveRejectToOwner(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	record: DispatchRecord,
	reason: string,
	ctx: Context,
): Promise<void> {
	const owner = await runtime.conversation(record.ownerConversationId, ctx);
	if (owner !== undefined) {
		await owner.submit(
			{
				type: "input",
				content: [
					`【router 裁决 · 打回】工作 PR 已全部合并，但 router 运行 /opsx-archive 归档未通过：${reason}`,
					"分派已按打回重置：旧 PR 记录已清空（以 note 留痕），请补正产物后重新经 `report_to_router`（status=stage_done, stage=apply）请示，重走「提交 → push → 提 PR」。",
				].join("\n"),
				requestId: `router:archive-rejected:${file}:${seq}:${round}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	}
	await resetDispatchFromAwaitingMerge(runtime, round, file, ctx, reason);
}

/** 归档产物推送失败：失败全文投回 router（同 reroute 形态）+ 同一 commit 清空 ruling + note 留痕；
 * 分派仍 awaiting_merge（下一轮对账重试归档）。 */
export async function rerouteArchiveFailure(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	conversationId: ConversationId,
	reason: string,
	ctx: Context,
): Promise<void> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle !== undefined) {
		await handle.submit(
			{
				type: "input",
				content: [
					`【归档失败 · 第 ${round} 轮】条目 ${file} 的归档命令已 approve，但归档产物推送失败（分派保持等待合并，下一轮对账重试归档）。`,
					`失败原因与完整输出：\n${reason}`,
				].join("\n"),
				requestId: `router:archive-failed:${file}:${seq}:${round}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	}
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_merge" || current.reportSeq !== seq) return undefined;
			delete current.ruling;
			current.note = `归档产物推送失败（第 ${round} 轮）：${reason}`;
			return undefined;
		},
		ctx,
	);
}

/** approve 处置的写回（同一 commit）：prs[] 增 archive 记录 + 清空 ruling + note 留痕；status 保持
 * awaiting_merge（归档 PR merged / 直推成功后的收口归批 G §6）。 */
export async function commitArchiveRecord(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	note: string,
	archivePrs: readonly PrRecord[],
	ctx: Context,
): Promise<void> {
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_merge" || current.reportSeq !== seq) return undefined;
			current.prs = [...(current.prs ?? []), ...archivePrs];
			// 处置完成清空待处置裁决（design D17：防陈旧裁决被重放；裁决理由经 note 留痕）
			delete current.ruling;
			current.note = note;
			return undefined;
		},
		ctx,
	);
}
