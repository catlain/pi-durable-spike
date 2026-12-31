// 阶段命令触发的流程编排（change durable-router-owner-worker 批 R2 任务 6.11，design D15 ②③；批 T 任务
// 6.20 改造，design D17：裁决不再从会话回答文本解析——router 会话在每条命令的 run 里经 submit_ruling
// 提交（工具内校验合格写 DispatchRecord.ruling），本相位经 rulingFromDoc 只读 doc，处置完成在同一 commit
// 清空）。owner 的 stage_done(propose) / stage_done(apply) 不走通用裁决输入（router-gate-resolve.ts），
// 而是触发 gate 向 router 会话提交阶段命令（输入组装在 stage-command-input.ts：请示事实前缀 + 命令展开
// 文本 + 裁决提交方式尾段）：
//   stage_done(propose) → /opsx-review <change>；stage_done(apply) → /opsx-verify <change>，
//   verify 通过后继续提交 /opsx-archive <change> → 归档完成 = 事项完成 → 程序收口。
// requestId 契约：`router:stage:<file>:<seq>:<stage>:<round>`（verify 用 owner 请示的阶段 apply；
// archive 提交是 router 侧后续命令，stage 段如实写 archive）。带轮次：重试（未提交合格裁决留痕后下一周期
// 重试）是新的一次 run，不会被去重拿回旧结论（requestRuling 同款理由）。
// 处置：
// - approve：propose 链投 owner（next 说明进 apply）、分派回 dispatched（deliverRuling 复用）；apply 链
//   verify approve 投 owner 告知（分派保持 awaiting_gate，stage-gate-delivery.ts verifyApproveNotice）
//   后继续提交 archive；archive approve = 事项完成 → closeApprovedDispatch 收口 + 核销挂账条目
//   （5.75 已关条目则核销幂等，router-close.ts 批 O 口径）。
// - reject：propose / verify 用 deliverRuling（`router:ruling:<file>:<seq>`）；archive 用
//   archiveRejectToOwner（独立 requestId 免撞 verify 已占用的裁决键）。分派回 dispatched，owner 补正后
//   重新请示（apply 链重走 verify + archive）。
// - ask_user：applyAskUserRuling（与普通请示共用，design D4 闭环）。
// - 未提交合格裁决 / 无回答：reportMissingRuling / markAttempted 留痕不投（重试留给下一周期轮转；
//   apply 链从头重走 verify）。
// - change 名：先从本次请示的产物提取，取不到回退分派留存的 changeName；都取不到 → 程序侧通知 owner 补齐产物重新
//   请示，并在同一提交里标记该 seq 已处理、分派回 dispatched（run5 缺口修复：此前只留痕不通知，分派永久卡
//   awaiting_gate）；提取成功即写留存。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { expandCommand } from "./prompt-templates.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { DispatchRecord } from "./dispatch-record.ts";
import {
	applyAskUserRuling,
	markAttempted,
	reportMissingRuling,
	requestRuling,
	rulingFromDoc,
} from "./router-gate-resolve.ts";
import { closeApprovedDispatch } from "./router-close.ts";
import { deliverRuling } from "./ruling-delivery.ts";
import { archiveRejectToOwner, missingChangeNotice, rememberChangeName, verifyApproveNotice } from "./stage-gate-delivery.ts";
import { changeNameInArtifacts, stageCommandInput } from "./stage-command-input.ts";

/** 提交阶段命令并等结算（形态同 router-gate-resolve.ts requestRuling，提交内容不同；裁决经 submit_ruling
 * 落 doc，由调用方 rulingFromDoc 读取——本函数只返回是否有回答条目）。 */
async function requestStageRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	record: DispatchRecord,
	conversationId: ConversationId,
	cwd: string,
	command: string,
	what: string,
	stage: string,
	ctx: Context,
): Promise<boolean> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle === undefined) return false;
	const submission = await handle.submit(
		{
			type: "input",
			content: stageCommandInput(round, file, record, command, what),
			requestId: `router:stage:${file}:${seq}:${stage}:${round}`,
			whenBusy: "followUp",
		},
		ctx,
	);
	const settled = await submission.wait(ctx);
	return "answer" in settled;
}

/** 裁决未提交合格结论 / 无回答的留痕（router-gate-resolve.ts reportMissingRuling 同款口径，文案带阶段名）。 */
async function reportMalformed(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	stage: string,
	answered: boolean,
	ctx: Context,
): Promise<void> {
	console.error(`[router] 条目 ${file} 请示 #${seq}（${stage} 阶段命令）：router 未提交合格裁决（doc 无本轮 ruling），留待下次唤醒重试`);
	await markAttempted(runtime, file, seq, ctx);
	if (answered) {
		runtime.report(
			new Error(`router 对条目 ${file} 请示 #${seq}（${stage} 阶段命令）未提交合格裁决（doc 无本轮 ruling），不投 owner，留待下次唤醒重试`),
		);
	}
}

/**
 * 单条 stage_done(propose) / stage_done(apply) 请示的阶段命令流程（router-gate.ts 相位编排逐条调用）。
 * propose：/opsx-review 一条命令；apply：/opsx-verify → approve 后继续 /opsx-archive → approve 收口。
 */
export async function resolveStageCommandGate(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conversationId: ConversationId,
	cwd: string,
	ctx: Context,
): Promise<void> {
	const seq = record.reportSeq;
	const stage = record.gate?.stage;
	if (seq === undefined || (stage !== "propose" && stage !== "apply")) return;
	// change 名：本次请示产物里提取 → 取不到回退分派留存的 changeName（run5 缺口修复，挂账 20261231-121143-51）
	const extracted = changeNameInArtifacts(record.gate?.artifacts);
	const change = extracted ?? record.changeName;
	if (change === undefined) {
		// 无从得知：程序侧通知 owner 补齐产物重新请示，并在同一提交里标记该 seq 已处理、分派回 dispatched
		// （通知先投递后提交，崩溃重放不丢通知——此前只 markAttempted 留痕不通知，分派永久卡 awaiting_gate）
		await missingChangeNotice(runtime, round, file, seq, record, ctx);
		runtime.report(new Error(`条目 ${file} 请示 #${seq} 的产物清单未含 change 目录路径，且本分派此前未留存 change 名，无法确定阶段命令的 <change> 参数；已通知 owner 补齐产物重新请示`));
		return;
	}
	if (extracted !== undefined && extracted !== record.changeName) {
		await rememberChangeName(runtime, file, extracted, ctx);
	}
	// ── 第一条命令：propose → /opsx-review；apply → /opsx-verify ──
	const firstOp = stage === "propose" ? "review" : "verify";
	const firstAnswered = await requestStageRuling(
		runtime, round, file, seq, record, conversationId, cwd,
		expandCommand(`/opsx-${firstOp} ${change}`, cwd),
		firstOp === "review" ? "审查（review）" : "验证（verify）",
		stage,
		ctx,
	);
	const ruling = await rulingFromDoc(runtime, file, seq, ctx);
	if (ruling === undefined) {
		await reportMalformed(runtime, file, seq, stage, firstAnswered, ctx);
		return;
	}
	if (ruling.decision === "ask_user") {
		await applyAskUserRuling(runtime, round, file, seq, ruling, ctx);
		return;
	}
	if (stage === "propose") {
		// propose 链：approve / reject 都是标准裁决投 owner、分派回 dispatched
		if (ruling.decision !== "approve" && ruling.decision !== "reject") return;
		await deliverRuling(runtime, round, file, seq, record.ownerConversationId, ruling, undefined, ctx);
		return;
	}
	// ── apply 链：verify 的裁决 ──
	if (ruling.decision === "reject") {
		await deliverRuling(runtime, round, file, seq, record.ownerConversationId, ruling, undefined, ctx);
		return;
	}
	// verify approve：告知 owner 进归档（归档由 router 运行）、分派保持 awaiting_gate，继续 /opsx-archive
	await verifyApproveNotice(runtime, round, file, seq, record, ruling, ctx);
	const archiveAnswered = await requestStageRuling(
		runtime, round, file, seq, record, conversationId, cwd,
		expandCommand(`/opsx-archive ${change}`, cwd),
		"归档（archive）",
		"archive",
		ctx,
	);
	const archiveRuling = await rulingFromDoc(runtime, file, seq, ctx);
	if (archiveRuling === undefined) {
		// 归档命令后 router 未提交合格裁决：保持 awaiting_gate 留待下一周期重试（从头重走 verify + archive）
		await reportMalformed(runtime, file, seq, stage, archiveAnswered, ctx);
		return;
	}
	if (archiveRuling.decision === "ask_user") {
		await applyAskUserRuling(runtime, round, file, seq, archiveRuling, ctx);
		return;
	}
	if (archiveRuling.decision === "reject") {
		await archiveRejectToOwner(runtime, round, file, seq, record, archiveRuling.reason, ctx);
		return;
	}
	// 归档 approve = 事项完成 → 程序收口（分派 closed + 核销挂账条目，5.75 已关条目则核销幂等）；
	// 处置完成同一 commit 清空待处置裁决（design D17：防陈旧裁决被重放）
	await closeApprovedDispatch(runtime, file, seq, ctx, (current) => {
		current.gateAttemptedSeq = seq;
		delete current.ruling;
		current.note = current.note ?? archiveRuling.reason;
	});
}
