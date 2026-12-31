// 阶段命令触发的流程编排（change durable-router-owner-worker 批 R2 任务 6.11，design D15 ②③；批 T 任务
// 6.20 改造，design D17：裁决经 submit_ruling 提交，本相位经 rulingFromDoc 只读 doc，处置完成在同一 commit
// 清空；durable-router-pr-gate 批 D §3.5 / §3.6，design D4 / D5 / D6：apply 链 verify approve 改走 PR 门禁
// ——publisher（提交 + push + 提 PR）→ 告知 owner → 同一 commit 写 prs[] + 置 awaiting_merge；
// /opsx-archive 不再由 verify 通过触发（归档改合并后由对账在归档检出触发，批 F §5 接线）。
// 阶段命令在检出根运行（§3.6，design D4）：提交前把 router 会话 agent cwd configure 到该分派检出簇根
//（stageCommandCwd），run 结算后校回扫描根（realignRouterCwd 幂等；崩溃兜底另在 gate 相位开头与入睡前各校一次）。
// owner 的 stage_done(propose) / stage_done(apply) 不走通用裁决输入（router-gate-resolve.ts），
// 而是触发 gate 向 router 会话提交阶段命令（输入组装在 stage-command-input.ts：请示事实前缀 + 命令展开
// 文本 + 裁决提交方式尾段）：
//   stage_done(propose) → /opsx-review <change>；stage_done(apply) → /opsx-verify <change>。
// requestId 契约：`router:stage:<file>:<seq>:<stage>:<round>`。带轮次：重试（未提交合格裁决留痕后下一周期
// 重试）是新的一次 run，不会被去重拿回旧结论（requestRuling 同款理由）。
// 处置：
// - approve：propose 链投 owner（next 说明进 apply）、分派回 dispatched（deliverRuling 复用）；apply 链
//   verify approve：publisher 成功 → 同一 commit 写 prs[] + 置 awaiting_merge + 清空 ruling
//   （publishAndMarkAwaitingMerge；不收口不核销）→ 投 owner 告知（verifyApproveNotice：PR 已提、等待用户合并；
//   先写回后投递，理由见调用处注释）。
// - reject：propose / verify 都用 deliverRuling（`router:ruling:<file>:<seq>`）。分派回 dispatched，
//   owner 补正后重新请示（apply 链重走 verify）。
// - 提交 / push / 提 PR 失败：rerouteCommitFailure（保持 awaiting_gate、`router:commit-failed` 带轮次投回）。
// - ask_user：applyAskUserRuling（与普通请示共用，design D4 闭环）。
// - 未提交合格裁决 / 无回答：reportMissingRuling / markAttempted 留痕不投（重试留给下一周期轮转；
//   apply 链从头重走 verify）。
// - change 名：先从本次请示的产物提取，取不到回退分派留存的 changeName；都取不到 → 程序侧通知 owner 补齐产物重新
//   请示，并在同一提交里标记该 seq 已处理、分派回 dispatched（run5 缺口修复）；提取成功即写留存。
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { commitAndPrsInputOf, publishAndMarkAwaitingMerge, rerouteCommitFailure } from "./gate-publish.ts";
import { expandCommand } from "./prompt-templates.ts";
import { configureRouterCwd, realignRouterCwd, stageCommandCwd } from "./router-cwd.ts";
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
import { deliverRuling } from "./ruling-delivery.ts";
import { missingChangeNotice, rememberChangeName, verifyApproveNotice } from "./stage-gate-delivery.ts";
import { changeNameInArtifacts, stageCommandInput } from "./stage-command-input.ts";

/** 提交阶段命令并等结算（形态同 router-gate-resolve.ts requestRuling，提交内容不同；裁决经 submit_ruling
 * 落 doc，由调用方 rulingFromDoc 读取——本函数只返回是否有回答条目）。
 * cwd 切换（§3.6，design D4）：提交前把 router 会话 agent cwd configure 到该分派检出簇根（阶段命令在
 * 检出根运行），run 结算后校回扫描根（无条件幂等 configure）。 */
async function requestStageRuling(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	record: DispatchRecord,
	conversationId: ConversationId,
	command: string,
	what: string,
	stage: string,
	ctx: Context,
): Promise<boolean> {
	const handle = await runtime.conversation(conversationId, ctx);
	if (handle === undefined) return false;
	await configureRouterCwd(runtime, conversationId, stageCommandCwd(file), ctx);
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
	// 该轮 run 结算后校回（幂等；崩溃遗留另在 gate 相位开头与入睡前兑底）
	await realignRouterCwd(runtime, conversationId, ctx);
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
 * propose：/opsx-review 一条命令；apply：/opsx-verify → approve 走 PR 门禁置 awaiting_merge（/opsx-archive 不在此
 * 触发，归档改合并后由对账触发，批 F §5）。
 */
export async function resolveStageCommandGate(
	runtime: LoopRuntime,
	round: number,
	file: string,
	record: DispatchRecord,
	conversationId: ConversationId,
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
		// 同步本地快照：publisher 入参组装（commitAndPrsInputOf 的 PR 正文语境）用 record.changeName，
		// rememberChangeName 是另一个 commit 写 doc——快照不更新会把旧值（undefined）带给 PR 正文
		record.changeName = extracted;
	}
	// ── 第一条命令：propose → /opsx-review；apply → /opsx-verify（命令在检出根运行——展开 cwd 同为检出簇根）──
	const firstOp = stage === "propose" ? "review" : "verify";
	const firstAnswered = await requestStageRuling(
		runtime, round, file, seq, record, conversationId,
		expandCommand(`/opsx-${firstOp} ${change}`, stageCommandCwd(file)),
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
	// verify approve：publisher（提交 + push 分支 + 提 PR，IO 在 commit 外）→ 成功：同一 commit 写 prs[] +
	// 置 awaiting_merge + 清空 ruling（publishAndMarkAwaitingMerge；design D6——不收口不核销，/opsx-archive 不在此刻触发：
	// 归档改 PR 全部合并后由对账在归档检出触发，批 F §5 接线）。提交计划防御态：validateRuling 已拦缺 commit。
	if (ruling.commit === undefined) {
		await rerouteCommitFailure(
			runtime,
			round,
			file,
			seq,
			conversationId,
			"验证（verify）",
			undefined,
			"approve 未附提交计划（commit 字段缺失）——无法执行提交与提 PR。请核对产物后重新裁决：approve 附新的提交计划（commit.files 只列本条目产物绝对路径），或 reject 说明原因。",
			ctx,
		);
		return;
	}
	const result = await publishAndMarkAwaitingMerge(
		runtime,
		file,
		seq,
		round,
		commitAndPrsInputOf(record, file, ruling.commit),
		ctx,
	);
	if (!result.ok) {
		await rerouteCommitFailure(runtime, round, file, seq, conversationId, "验证（verify）", ruling.commit, result.text, ctx);
		return;
	}
	// 先写回后投递（与 ruling-delivery / missingChangeNotice 的「先投递后 commit」相反）：写回落定分派才离开
	// awaiting_gate——若先投递，投递后写回前崩溃重放时 ruling 仍在、gate 重处理本请示会重跑整轮 /opsx-verify
	// （新轮次 run + 派 reviewer），代价远大于丢一条告知；写回后投递前崩溃只是 owner transcript 少一条告知
	// ——awaiting_merge 拒收请示、owner 无后续动作，无行为后果。
	await verifyApproveNotice(runtime, file, seq, record, ruling, ctx);
}
