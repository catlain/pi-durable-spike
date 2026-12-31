// 阶段命令的投递侧（change durable-router-owner-worker 批 R2 任务 6.11；从 router-stage-gate.ts 拆出——
// shepherd 200 行阈值；批 T 任务 6.20：处置完成在同一 commit 清空 record.ruling，design D17 防陈旧裁决重放）。
// 与 ruling-delivery.ts（标准裁决投递，回 dispatched）的区别：
// - verifyApproveNotice：apply 链 verify 通过的告知——分派保持 awaiting_gate（archive 还要在 gate 相位
//   内继续跑，回 dispatched 会让核前置全失效、归档链断线）；投递 requestId 仍是 `router:ruling:<file>:<seq>`
//   （这是 owner stage_done(apply) 请示的裁决），文本明确告知归档由 router 运行、期间结束本轮不做动作。
// - archiveRejectToOwner：归档 reject 的打回——requestId `router:archive-rejected:<file>:<seq>:<round>`
//   独立键（verify 的 approve 已占用 `router:ruling:<file>:<seq>`，同键二次投递会被会话级 requestId
//   去重吞掉，owner 收不到打回）；分派回 dispatched，owner 补正后重新 stage_done(apply)。
// - missingChangeNotice / rememberChangeName（run5 缺口修复，挂账 20261231-121143-51）：change 名先从本次请示的
//   产物提取、取不到回退分派留存的 changeName；都取不到时程序侧通知 owner 补齐产物重新请示，并在同一提交里
//   标记该 seq 已处理、分派回 dispatched（此前只 markAttempted 留痕不通知，分派永久卡 awaiting_gate）。
//   提取成功即写留存（rememberChangeName）。
// 先投递后 commit（投递后 commit 前崩溃 → 重放再投被同 requestId 去重兜底）；commit 内按 seq 复核
// 前置状态（awaiting_gate && reportSeq === seq）。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { GateRuling } from "./gate-contract.ts";
import { rulingInput } from "./gate-input.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";

/** verify 通过的告知文本（owner 不跑归档——归档归 router，明确告知期间不动）。 */
function rulingNotice(file: string, ruling: GateRuling): string {
	return [
		`【router 裁决 · 放行】你对条目 ${file} 的阶段请示已被 router 裁决：approve。`,
		`理由：${ruling.reason}`,
		`下一步：${ruling.next ?? ""}`,
	].join("\n");
}

/**
 * apply 链 verify approve：投 owner 告知（next 说明进归档）+ 裁决写回，但分派保持 awaiting_gate
 * （router-stage-gate.ts 随后继续提交 /opsx-archive）。
 */
export async function verifyApproveNotice(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	record: DispatchRecord,
	ruling: GateRuling,
	ctx: Context,
): Promise<void> {
	const notice: GateRuling = {
		...ruling,
		next: ruling.next ?? "verify 通过：router 正在运行 /opsx-archive 归档（归档由 router 执行）。结束本轮等待；归档完成程序收口，归档发现问题会打回。",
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
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_gate" || current.reportSeq !== seq) {
				return undefined;
			}
			current.gateAttemptedSeq = seq;
			// verify 处置完成清空待处置裁决（design D17：防陈旧裁决被重放——归档命令的裁决需重新提交）
			delete current.ruling;
			current.note = ruling.reason;
			return undefined;
		},
		ctx,
	);
}

/** 归档 reject 的投回（独立 requestId 免撞 verify approve 已占用的裁决键）+ 分派回 dispatched。 */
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
					`【router 裁决 · 打回】你对条目 ${file} 的 apply 阶段请示已通过 verify，但 router 运行 /opsx-archive 归档未通过：${reason}`,
					"按理由补正后，对 apply 阶段再次经 report_to_router（status=stage_done，stage=apply）请示；不要跳到下一阶段。",
				].join("\n"),
				requestId: `router:archive-rejected:${file}:${seq}:${round}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	}
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_gate" || current.reportSeq !== seq) {
				return undefined;
			}
			current.status = "dispatched";
			current.gateAttemptedSeq = seq;
			// 处置完成清空待处置裁决（design D17：防陈旧裁决被重放；裁决理由经 note 留痕）
			delete current.ruling;
			current.note = reason;
			return undefined;
		},
		ctx,
	);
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
