// 阶段命令的投递侧（change durable-router-owner-worker 批 R2 任务 6.11；从 router-stage-gate.ts 拆出——
// shepherd 200 行阈值；批 T 任务 6.20 清空 record.ruling；durable-router-pr-gate 批 D §3.5：verify approve
// 改走 PR 门禁后，archiveRejectToOwner 退役（archive 命令移出 verify 链，归档改合并后对账触发——批 F §5）。
// 与 ruling-delivery.ts（标准裁决投递，回 dispatched）的区别：
// - verifyApproveNotice：apply 链 verify 通过的告知——awaiting_merge 写回由 gate-publish 的
//   publishAndMarkAwaitingMerge 同一 commit 负责，落定后才投 owner（先写回后投递，理由见调用方
//   router-stage-gate.ts）；本函数只投递，无 commit；改动已提交并提 PR，等用户在
//   GitHub 审查与合并；投递 requestId 仍是 `router:ruling:<file>:<seq>`（owner stage_done(apply) 请示的裁决）。
// - missingChangeNotice / rememberChangeName（run5 缺口修复，挂账 20261231-121143-51）：change 名先从本次请示的
//   产物提取、取不到回退分派留存的 changeName；都取不到时程序侧通知 owner 补齐产物重新请示，并在同一提交里
//   标记该 seq 已处理、分派回 dispatched（此前只 markAttempted 留痕不通知，分派永久卡 awaiting_gate）。
//   提取成功即写留存（rememberChangeName）。
// missingChangeNotice 先投递后 commit（通知丢失会让 owner 卡 awaiting_gate 永不重新请示——行为后果，顺序不能反）；
// verifyApproveNotice 相反、先写回后投递（丢告知无行为后果，重跑整轮 verify 才是代价）——两种顺序按崩溃窗口
// 各自的代价选，不是统一口径。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { GateRuling } from "./gate-contract.ts";
import { rulingInput } from "./gate-input.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";

/** verify 通过的告知文本（改动已提交并提 PR，等用户审查与合并；归档改合并后对账触发，owner 无需动作）。 */
function rulingNotice(file: string, ruling: GateRuling): string {
	return [
		`【router 裁决 · 放行】你对条目 ${file} 的阶段请示已被 router 裁决：approve。`,
		`理由：${ruling.reason}`,
		`下一步：${ruling.next ?? ""}`,
	].join("\n");
}

/**
 * apply 链 verify approve：投 owner 告知（PR 已提、等待用户在 GitHub 审查与合并）。只投递不 commit——
 * awaiting_merge 写回与 ruling 清空由 gate-publish.ts 的 publishAndMarkAwaitingMerge 同一 commit 负责
 * （design D6；先写回后投递——写回落定分派即离开 awaiting_gate，gate 不再重处理本请示；写回后投递前崩溃
 * 只是 owner transcript 少一条告知，awaiting_merge 拒收请示、owner 无后续动作，无行为后果）。
 */
export async function verifyApproveNotice(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	record: DispatchRecord,
	ruling: GateRuling,
	ctx: Context,
): Promise<void> {
	const notice: GateRuling = {
		...ruling,
		next: ruling.next ?? "verify 通过：改动已提交并提 PR，等待用户在 GitHub 审查与合并。结束本轮等待；合并后由对账触发归档与收口，PR 被关闭未合并会打回重做。",
	};
	const owner = await runtime.conversation(record.ownerConversationId, ctx);
	if (owner !== undefined) {
		await owner.submit(
			{
				type: "input",
				content: rulingNotice(file, notice),
				requestId: `router:ruling:${file}:${seq}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	}
}

/** 分派记录留存 change 名（本次请示产物里提取到时写入；已相同则不写）。 */
export async function rememberChangeName(
	runtime: LoopRuntime,
	file: string,
	change: string,
	ctx: Context,
): Promise<void> {
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current !== undefined && current.changeName !== change) current.changeName = change;
			return undefined;
		},
		ctx,
	);
}

/**
 * change 名无从得知（本次产物清单里没有、分派此前也没留存）时的处置（run5 死锁缺口修复，挂账 20261231-121143-51）：
 * 程序侧通知（非 router 裁决）请 owner 带产物路径重新请示；标记该 seq 已处理 + 分派回 dispatched 在同一提交里。
 * 顺序不能反——先投递后 commit：通知按 requestId 去重（同轮崩溃重放不重复投），commit 幂等（已标记则不写）。
 * 若先标记后投递，标记提交后崩溃会让该 seq 被视为已处理、gate 不再碰它，通知永远发不出去（与死锁同类）。
 * requestId 独立键 `router:notice:<file>:<seq>:<round>`；分派回 dispatched 后 owner 以新的 seq 重新请示即正常进 gate。
 */
export async function missingChangeNotice(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	record: DispatchRecord,
	ctx: Context,
): Promise<void> {
	const stage = record.gate?.stage ?? "apply";
	const owner = await runtime.conversation(record.ownerConversationId, ctx);
	if (owner === undefined) return;
	await owner.submit(
		{
			type: "input",
			content: [
				`【程序侧通知 · 非 router 裁决 · 无需修改任何产物】你对条目 ${file} 的阶段请示（#${seq}，stage=${stage}）未被处理：产物清单（artifacts）里没有 change 目录路径，程序无法确定要运行哪个 change 的阶段命令。`,
				`请经 report_to_router（status=stage_done，stage=${stage}）重新请示同一阶段，并在 artifacts 里写明 change 目录的完整路径（…/openspec/changes/<change 名>/…）。不要改动任何产物，不要跳到下一阶段。`,
			].join("\n"),
			requestId: `router:notice:${file}:${seq}:${round}`,
			whenBusy: "followUp",
		},
		ctx,
	);
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current !== undefined && current.reportSeq === seq && current.gateAttemptedSeq !== seq) {
				current.gateAttemptedSeq = seq;
				current.status = "dispatched";
				current.note = `请示 #${seq} 的产物清单未含 change 目录路径且无留存 change 名，未运行阶段命令；已通知 owner 带产物路径重新请示（第 ${round} 轮）`;
			}
			return undefined;
		},
		ctx,
	);
}
