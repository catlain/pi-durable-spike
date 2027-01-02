// 阶段请示裁决的提交契约与标准校验（change durable-router-owner-worker：任务 3.10 建输出契约，design
// D6 / D13；批 R1 任务 6.10 增 commit 提交计划字段，design D15 ④⑤；批 T 任务 6.20 重构，design D17
// 「同类输出同批改」：裁决从「回答末尾 JSON 块 + 程序解析」改为「router 经提交工具 submit_ruling 提交 +
// 工具内按标准校验」——标准单源 = 本文件的 validateRuling（纯函数），gate / done / stage 相位只读校验
// 通过的结果（DispatchRecord.ruling），不解析会话自由文本。从 scan-contract.ts 拆出（shepherd 200 行
// 阈值；与 scan-contract.ts 同构——「router 发给程序的结构化结论」按扫描 / 裁决两组分开）。
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DispatchRecord } from "./dispatch-record.ts";

/**
 * 阶段请示裁决的提交契约（拼进裁决 / 完成检查 / 阶段命令三类输入尾段；design D6 / D13 / D15 / D17）：
 * router 会话对 owner 的一次请示给出三态裁决 + 理由，经 submit_ruling 工具提交；done 完成检查的
 * approve 必须附提交计划。提交说明口径段（三态含义 / commit 何时必填）沿自原输出契约。
 */
export const GATE_CONTRACT = `## 裁决提交方式（必须遵守）
判断完成后，调用 submit_ruling 工具提交裁决：file = 本请示条目的 backlog 文件名、seq = 本请示序号（见上方请示事实），decision / reason 必填，next / question / commit 按下方口径选填。程序逐条校验：被拒不等于失败——按返回的问题逐条修正后重新调用，直到返回 ok；未成功提交 = 本次请示留待下次唤醒重试。非 ask_user 时不要填 question（填了会被忽略并在回执说明）。
口径：approve = 放行（进入下一阶段；或对阻塞 / 裁决请示给出可执行的处置意见，写在 next，approve 必填 next）；reject = 打回，reason 必须写清缺什么、要补什么（next 可选）；ask_user = 按四大原则判不了或与既往决策冲突，question 必填（要问用户的问题，含背景与候选方向）。commit 仅两种形态的 approve 填写且必填：完成检查（请示类型 done）与 stage_done(apply) 的 verify 通过——files 只列本条目产物（绝对路径、排除他方在途改动），message 是提交说明——提交由程序执行，你不运行 git；其余裁决（含其余阶段放行与 PR 审查）不要填 commit。合并后归档的裁决（分派处于 awaiting_merge、输入为归档命令）：approve 必填 next 写归档结论说明——归档提交由 /opsx-archive 命令自身在归档检出完成，你 SHALL NOT 运行 git push / gh pr merge（推送与提 PR 由程序在你 approve 后执行）；reject 的 reason 写清归档缺什么、要补什么。PR 审查的裁决（分派处于 awaiting_merge、输入为 PR 审查命令）：decision 只给 approve（无 Critical）或 reject（含 Critical）；reject 的 reason 按 Critical 逐条写清问题与补正要求，但 reason 上限 500 字——findings 多时只写要点摘要，全文由程序落审查报告承载（报告路径随审查命令给出），不要试图在 reason 里塞全部明细；approve 不要求 next / commit——合并、Warning 留痕与报告落盘由程序在你裁决后执行，你 SHALL NOT 运行 git / gh 命令。只对本次请示作裁决。`;

/** 阶段裁决三态（design D6）。 */
export type GateDecision = "approve" | "reject" | "ask_user";

/** 提交计划（done 检查的 approve 附带；design D15 ⑤：程序按文件所在仓执行，不 push）。 */
export type CommitPlan = {
	files: string[];
	message: string;
};

/** 裁决内容形状（投 owner 文本组装 / ask_user 落问题共用；不含请示锚定与提交时刻）。 */
export type GateRuling = {
	decision: GateDecision;
	reason: string;
	/** approve 时给 owner 的下一步说明。 */
	next?: string;
	/** ask_user 时要问用户的问题。 */
	question?: string;
	/** done 检查的 approve 附带的提交计划（其余形态程序忽略）。 */
	commit?: CommitPlan;
};

/**
 * 一次裁决的提交结果（submit_ruling 参数经校验合格后的落库形态；DispatchRecord.ruling 的载体）：
 * seq / round 锚定被裁决的请示（相位读取时据此拒绝陈旧裁决，design D17 ⑤），submittedAt 由工具补
 * 提交时刻。处置完成后相位在同一 commit 清空该字段（防陈旧裁决被重放）。
 */
export type Ruling = GateRuling & { seq: number; round: number; submittedAt: number };

/** validateRuling 的输出（规整后的裁决，submittedAt 留给工具补——纯函数不取时钟）。 */
export type ValidatedRuling = Omit<Ruling, "submittedAt">;

/** submit_ruling 的参数形态（工具入参原样；字段值不做类型假定，全部经校验）。 */
export type RulingPayload = {
	file: unknown;
	seq: unknown;
	decision: unknown;
	reason: unknown;
	next?: unknown;
	question?: unknown;
	commit?: unknown;
};

/** 裁决校验的上下文（submit_ruling 的 execute 构造）：该条目的分派记录（无则 undefined）与本轮轮次。 */
export type RulingContext = {
	/** 按 payload.file 查到的分派记录；doc.dispatches 里没有 = 未派单或已收口。 */
	record: DispatchRecord | undefined;
	/** 本轮轮次（doc.round；写入 Ruling.round 供相位拒绝跨轮陈旧裁决）。 */
	round: number;
};

/** 校验裁决：ok = 规整后的裁决（可落库）；否则 errors 逐条列出全部违反项。 */
export type RulingVerdict = { ok: true; value: ValidatedRuling } | { ok: false; errors: string[] };

const REASON_MAX = 500;
const DECISIONS: ReadonlySet<string> = new Set(["approve", "reject", "ask_user"]);
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * 裁决提交的标准校验（design D17 标准单源）：逐条规则校验，每条违反生成一条精确到字段的中文错误
 * （全部累积返回，不首错即停，模型一次拿到完整修正清单）；全部通过才输出规整后的 ValidatedRuling
 * （strict JSON 安全：无值键不落）。规则：
 * - file 的分派记录存在（ctx.record）、状态 awaiting_gate（owner 已请示待裁决）或 awaiting_merge
 *   （合并后归档待裁决——design D9 批 F §5.2：分派在 PR 全 merged 后触发归档命令，此时归档裁决
 *   复用 record.ruling 载体，报告 seq 与「本轮」锚定不变；publishAndMarkAwaitingMerge 已清空旧裁决）、
 *   record.reportSeq === seq；
 * - decision 三选一；reason 非空且 ≤ 500 字；
 * - ask_user → question 非空；非 ask_user 时 question 忽略（空串视同未填，回执由工具说明）；
 * - approve 且分派 awaiting_gate 且请示类型 done 或 stage_done(apply)（verify 通过，任务 3.3）→ commit
 *   必填：files 非空数组、每项是绝对路径且文件存在、message 非空；awaiting_merge（PR 审查 / 归档两语境，
 *   change durable-pr-review-gate 任务 1.2，design D3）的 approve 不要求 commit——归档提交由
 *   /opsx-archive 命令自身在归档检出完成（design D9），审查合并由程序在裁决后执行——归档语境走
 *   next 必填分支（现行口径保持），审查语境 next 也不要求；
 * - approve 且其他请示类型 → next 非空；reject → next 可选。
 */
export function validateRuling(payload: RulingPayload, ctx: RulingContext): RulingVerdict {
	const errors: string[] = [];
	const file = typeof payload.file === "string" ? payload.file : "";
	const seq = payload.seq;
	if (file === "") errors.push("file 必须是本请示条目的 backlog 文件名（非空字符串）");
	if (typeof seq !== "number" || !Number.isInteger(seq)) {
		errors.push(`seq 必须是整数（本请示序号），收到 ${JSON.stringify(seq ?? null)}`);
	}
	const record = ctx.record;
	// awaiting_merge 上的裁决分两语境（change durable-pr-review-gate 任务 1.2，design D3）：prs[] 存在
	// state === "open" 且无 review 痕迹的记录 = 审查语境（PR 审查命令的裁决）；否则（含无 prs 的旧形态）
	// = 归档语境（合并后归档命令的裁决，design D9 批 F §5.2 既有口径）。两语境互斥；其余非 awaiting_gate
	// 状态照旧拒绝。
	const isAwaitingMerge = record?.status === "awaiting_merge";
	const hasPendingReview = (record?.prs ?? []).some((pr) => pr.state === "open" && pr.review === undefined);
	const isReviewRuling = isAwaitingMerge && hasPendingReview;
	const isArchiveRuling = isAwaitingMerge && !hasPendingReview;
	if (record === undefined) {
		errors.push(`file「${file === "" ? "…" : file}」没有对应的分派记录（未派单或已收口）`);
	} else {
		if (record.status !== "awaiting_gate" && !isAwaitingMerge) {
			errors.push(`分派状态必须为 awaiting_gate（owner 已请示待裁决）或 awaiting_merge（PR 审查 / 合并后归档待裁决），当前 ${record.status}`);
		}
		if (record.reportSeq !== seq) {
			errors.push(`seq 必须等于当前请示序号 ${record.reportSeq ?? "（无）"}，收到 ${JSON.stringify(seq ?? null)}`);
		}
	}
	const decision = payload.decision;
	if (typeof decision !== "string" || !DECISIONS.has(decision)) {
		errors.push(`decision「${JSON.stringify(decision ?? null)}」不在 approve | reject | ask_user 之内`);
	}
	if (!nonEmpty(payload.reason)) errors.push("reason 缺失：必须写一句话裁决理由");
	else if ((payload.reason as string).length > REASON_MAX) errors.push(`reason 超过 ${REASON_MAX} 字`);
	const isDone = record?.gate?.kind === "done";
	// 任务 3.3：stage_done(apply) 的 approve（verify 通过）同样必填提交计划（spec「change route 的提交计划」：
	// 与 done 完成检查 approve 同标准，由 validateRuling 单源校验）。awaiting_merge 两语境的 approve 均不在此列——
	// 此时 record.gate 仍是上一次 stage_done(apply) 请示的残留，但归档提交由命令自身完成、审查合并由程序
	// 执行，都不收提交计划（design D9 / D3）；done / verify 的 commit 必填面只在 awaiting_gate（待裁决请示）触发，不动。
	const isApplyVerify = record?.gate?.kind === "stage_done" && record?.gate?.stage === "apply";
	if (decision === "ask_user" && !nonEmpty(payload.question)) {
		errors.push("question 缺失：decision = ask_user 时必须写要问用户的问题（含背景与候选方向）");
	}
	if (decision === "approve" && !isAwaitingMerge && (isDone || isApplyVerify)) {
		validateCommitPlan(payload.commit, errors);
	} else if (decision === "approve" && !isReviewRuling) {
		// 归档语境（isAwaitingMerge 且无待审 PR）保持 next 必填（现行口径）；审查语境（isReviewRuling）不要求——
		// 合并 / Warning 留痕由程序在裁决后执行，无「下一步说明」面（design D3）。
		if (!nonEmpty(payload.next)) errors.push("next 缺失：approve 时必须写给 owner 的下一步说明（进入哪个阶段、注意什么）");
	}
	if (errors.length > 0) return { ok: false, errors };
	const d = decision as GateDecision;
	return {
		ok: true,
		value: {
			seq: seq as number,
			round: ctx.round,
			decision: d,
			reason: payload.reason as string,
			...(nonEmpty(payload.next) ? { next: payload.next as string } : {}),
			...(d === "ask_user" && nonEmpty(payload.question) ? { question: payload.question as string } : {}),
			...(d === "approve" && !isAwaitingMerge && (isDone || isApplyVerify)
				? { commit: normalizeCommitPlan(payload.commit as { files: string[]; message: string }) }
				: {}),
		},
	};
}

/** commit 字段校验（done 检查 / stage_done(apply) verify 通过的 approve 必填）：形态 / files 逐项 / message，违反项追加进 errors。 */
function validateCommitPlan(raw: unknown, errors: string[]): void {
	const commit = raw as { files?: unknown; message?: unknown } | undefined;
	if (commit === undefined || commit === null || typeof commit !== "object") {
		errors.push("commit 缺失：完成检查（done）或 verify 通过（stage_done apply）的 approve 必须附提交计划 { files, message }");
		return;
	}
	const files = commit.files;
	if (!Array.isArray(files) || files.length === 0) {
		errors.push("commit.files 必须是非空数组（只列本条目产物的绝对路径）");
	} else {
		for (const [index, item] of files.entries()) {
			if (typeof item !== "string" || item === "") errors.push(`commit.files[${index}] 必须是非空字符串`);
			else if (!isAbsolute(item)) errors.push(`commit.files[${index}]「${item}」不是绝对路径`);
			else if (!existsSync(item)) errors.push(`commit.files[${index}]「${item}」指向的文件不存在`);
		}
	}
	if (!nonEmpty(commit.message)) errors.push("commit.message 缺失：必须写提交说明");
}

/** commit 字段规整（仅在 validateCommitPlan 全过后调用）。 */
function normalizeCommitPlan(commit: { files: string[]; message: string }): CommitPlan {
	return { files: [...commit.files], message: commit.message };
}
