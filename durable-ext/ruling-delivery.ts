// 裁决投递（change durable-router-owner-worker 批 R2 任务 6.11 从 router-gate-resolve.ts 拆出——
// shepherd 200 行阈值；阶段命令流程（router-stage-gate.ts）的 propose / verify 裁决复用同一投递）。
// approve / reject 裁决投 owner（requestId `router:ruling:<file>:<seq>`）+ 分派回 dispatched + 处置完成
// 同一 commit 清空 record.ruling（批 T 任务 6.20，design D17：防陈旧裁决被重放；裁决理由经 note 留痕）。
// 先投递后 commit（投递后 commit 前崩溃 → 重放再投被同 requestId 去重兜底）；commit 内按 seq 复核
// 前置状态（awaiting_gate && reportSeq === seq），重放 / 竞态下不把处置写到已变化的分派上。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { GateRequestKind } from "./dispatch-record.ts";
import type { GateRuling } from "./gate-contract.ts";
import { rulingInput } from "./gate-input.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";

export async function deliverRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	ownerConversationId: ConversationId,
	ruling: GateRuling,
	gateKind: GateRequestKind | undefined,
	ctx: Context,
): Promise<void> {
	const owner = await runtime.conversation(ownerConversationId, ctx);
	if (owner !== undefined) {
		await owner.submit(
			{
				type: "input",
				content: rulingInput(file, ruling, gateKind),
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
			current.status = "dispatched";
			current.gateAttemptedSeq = seq;
			// 处置完成清空待处置裁决（design D17：防陈旧裁决被重放；裁决理由经 note 留痕）
			delete current.ruling;
			current.note = ruling.reason;
			return undefined;
		},
		ctx,
	);
}
