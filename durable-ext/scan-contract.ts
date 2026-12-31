// router 扫描结论的标准单源与 gate 解析共用件（change durable-router-owner-worker：任务 3.3 / 3.9 建
// 契约；批 T 任务 6.18 重构，design D17：扫描结论从「回答末尾 JSON 块 + 程序解析」改为「router 经提交
// 工具 submit_scan_result 提交 + 工具内按标准校验」——标准单源 = 本文件的 validateScanSubmission（纯
// 函数），程序只读校验通过的结果（RouterDoc.scanSubmission），不解析会话自由文本；D3 / D11 / D12 相应
// 修订，扫描侧的回答解析函数随之删除）。
// - ScanSubmission / validateScanSubmission：提交标准（round 对齐、清单覆盖、四分类口径、to_dispatch
//   全覆盖与分诊必填、in_progress 不派），每条违反生成一条精确到字段与序号的中文错误；
// - ClassificationEntry / ToDispatchEntry / TriageRoute：结论条目类型（提交参数、校验输出与 doc 写回共用）。
// gate 侧（裁决提交工具 submit_ruling，批 T 任务 6.20）同范式落地在 gate-contract.ts（标准单源
// validateRuling）；本文件不再持有 gate 侧共用件（lastJsonBlock / answerText 随裁决解析删除）。
import type { ClassificationCategory } from "./router-doc.ts";

/** router 提交的一条四分类结论（submit_scan_result 的 classifications 项；doc.classifications 写回同源）。 */
export type ClassificationEntry = {
	file: string;
	category: ClassificationCategory;
	change?: string;
	note?: string;
};

/** 分诊 route（批 R1 任务 6.9，design D15 ①：分诊归 router，拿不准按 change）。 */
export type TriageRoute = "quick_fix" | "change";

/**
 * to_dispatch 里的一条派单选择（router 对某条 needs_dispatch 条目的排序位与理由；design D11 修订；
 * 批 R1 任务 6.9 增分诊 route 与理由，design D15 ①；6.18 起字段必填由 validateScanSubmission 把关）。
 */
export type ToDispatchEntry = {
	file: string;
	reason?: string;
	route: TriageRoute;
	/** 分诊理由（拿不准按 change 时也写明判据）。 */
	triageReason?: string;
};

/**
 * 一次扫描提交的规整形态（submit_scan_result 参数经校验合格后的输出；RouterDoc.scanSubmission 的载体，
 * 每轮提交覆写）。toDispatch 保持 router 给出的「最该派 → 最不该派」顺序，程序只按剩余名额从队首取用、
 * 不另行排序（design D11）。
 */
export type ScanSubmission = {
	round: number;
	classifications: ClassificationEntry[];
	toDispatch: ToDispatchEntry[];
};

/** doc.scanSubmission 的落库形态（ScanSubmission + 提交时刻；strict JSON，无 undefined 键）。 */
export type ScanSubmissionRecord = ScanSubmission & { submittedAt: number };

/** 提交校验的上下文（submit_scan_result 的 execute 构造）：本轮轮次与两份程序侧确定性清单。 */
export type ScanSubmissionContext = {
	/** 本轮轮次（doc.round；提交的 round 必须与之相等）。 */
	round: number;
	/** 本轮清单文件集（两层 backlog 非 closed 条目，scan-input.ts collectScanFiles）。 */
	scanFiles: ReadonlySet<string>;
	/** in_progress 文件集（已有人承接，scan-input.ts collectInProgressFiles）。 */
	inProgressFiles: ReadonlySet<string>;
};

/** 提交校验的输入（工具参数原样形态：to_dispatch snake_case；字段值不做类型假定，全部经校验）。 */
export type ScanSubmissionInput = {
	round: unknown;
	classifications: unknown;
	to_dispatch: unknown;
};

/** 校验裁决：ok = 规整后的提交（可落库）；否则 errors 逐条列出全部违反项。 */
export type ScanSubmissionVerdict = { ok: true; value: ScanSubmission } | { ok: false; errors: string[] };

const CATEGORIES: ReadonlySet<string> = new Set(["resolved", "has_change", "in_flight", "needs_dispatch"]);
const ROUTES: ReadonlySet<string> = new Set(["quick_fix", "change"]);
const NOTE_MAX = 500;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * 扫描提交的标准校验（design D17 标准单源）：逐条规则校验，每条违反生成一条精确到字段与序号的中文
 * 错误（全部累积返回，不首错即停，模型一次拿到完整修正清单）；全部通过才输出规整后的 ScanSubmission
 * （strict JSON 安全：无值键不落）。规则：
 * - round 等于本轮（ctx.round = doc.round）；
 * - classifications：每项 file 属本轮清单且不重复、category 四选一、has_change 必带 change、note 非空
 *   且 ≤ 500 字；本轮清单每条恰好被分类一次（缺失列前 10 个文件名 + 总数）；in_progress 条目必须归
 *   in_flight；
 * - to_dispatch：每项 file 必须是 category = needs_dispatch 的条目且不重复、全部 needs_dispatch 一条
 *   不漏、route 二选一、reason / triage_reason 非空且 ≤ 500 字；in_progress 条目不得出现。
 */
export function validateScanSubmission(payload: ScanSubmissionInput, ctx: ScanSubmissionContext): ScanSubmissionVerdict {
	const errors: string[] = [];
	if (payload.round !== ctx.round) errors.push(`round 必须等于本轮 ${ctx.round}，收到 ${JSON.stringify(payload.round) ?? "undefined"}`);
	if (!Array.isArray(payload.classifications)) errors.push("classifications 必须是数组");
	if (!Array.isArray(payload.to_dispatch)) errors.push("to_dispatch 必须是数组");
	const items = Array.isArray(payload.classifications) ? (payload.classifications as Record<string, unknown>[]) : [];
	const dispatch = Array.isArray(payload.to_dispatch) ? (payload.to_dispatch as Record<string, unknown>[]) : [];
	const classified = new Set<string>();
	const needsDispatch = new Set<string>();
	for (const [index, item] of items.entries()) {
		const file = typeof item.file === "string" ? item.file : "";
		if (file === "") errors.push(`classifications[${index}].file 必须是非空字符串`);
		else if (!ctx.scanFiles.has(file)) errors.push(`classifications[${index}].file「${file}」不在本轮清单`);
		else if (classified.has(file)) errors.push(`classifications[${index}] 对「${file}」重复分类`);
		else classified.add(file);
		const category = item.category;
		if (typeof category !== "string" || !CATEGORIES.has(category)) {
			errors.push(`classifications[${index}].category「${JSON.stringify(category ?? null)}」不在 resolved | has_change | in_flight | needs_dispatch 之内`);
		}
		if (category === "has_change" && !nonEmpty(item.change)) {
			errors.push(`classifications[${index}].change 缺失：category = has_change 时必须写对应的 change 名`);
		}
		if (!nonEmpty(item.note)) errors.push(`classifications[${index}].note 缺失：必须写一句话判定理由`);
		else if ((item.note as string).length > NOTE_MAX) errors.push(`classifications[${index}].note 超过 ${NOTE_MAX} 字`);
		if (file !== "" && ctx.inProgressFiles.has(file) && category !== "in_flight") {
			errors.push(`classifications[${index}].file「${file}」是 in_progress 条目（已有人承接），必须归 in_flight`);
		}
		if (category === "needs_dispatch" && file !== "" && !ctx.inProgressFiles.has(file)) needsDispatch.add(file);
	}
	const unclassified = [...ctx.scanFiles].filter((file) => !classified.has(file));
	if (unclassified.length > 0) {
		const shown = unclassified.slice(0, 10).join("、");
		errors.push(`本轮清单还有 ${unclassified.length} 条未分类：${shown}${unclassified.length > 10 ? ` 等共 ${unclassified.length} 条` : ""}`);
	}
	const listed = new Set<string>();
	for (const [index, item] of dispatch.entries()) {
		const file = typeof item.file === "string" ? item.file : "";
		if (file === "") errors.push(`to_dispatch[${index}].file 必须是非空字符串`);
		else if (ctx.inProgressFiles.has(file)) errors.push(`to_dispatch[${index}].file「${file}」是 in_progress 条目（已有人承接），不得派单`);
		else if (!needsDispatch.has(file)) errors.push(`to_dispatch[${index}].file「${file}」不是 category = needs_dispatch 的条目`);
		else if (listed.has(file)) errors.push(`to_dispatch[${index}] 对「${file}」重复派单`);
		else listed.add(file);
		if (typeof item.route !== "string" || !ROUTES.has(item.route)) {
			errors.push(`to_dispatch[${index}].route「${JSON.stringify(item.route ?? null)}」不在 quick_fix | change 之内`);
		}
		if (!nonEmpty(item.reason)) errors.push(`to_dispatch[${index}].reason 缺失：必须写一句话派单理由`);
		else if ((item.reason as string).length > NOTE_MAX) errors.push(`to_dispatch[${index}].reason 超过 ${NOTE_MAX} 字`);
		if (!nonEmpty(item.triage_reason)) errors.push(`to_dispatch[${index}].triage_reason 缺失：必须写一句话分诊理由`);
		else if ((item.triage_reason as string).length > NOTE_MAX) errors.push(`to_dispatch[${index}].triage_reason 超过 ${NOTE_MAX} 字`);
	}
	const unlisted = [...needsDispatch].filter((file) => !listed.has(file));
	if (unlisted.length > 0) errors.push(`以下 needs_dispatch 条目未列入 to_dispatch（一条不漏）：${unlisted.join("、")}`);
	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		value: {
			round: payload.round as number,
			classifications: items.map((item) => ({
				file: item.file as string,
				category: item.category as ClassificationEntry["category"],
				...(item.category === "has_change" && nonEmpty(item.change) ? { change: item.change as string } : {}),
				...(nonEmpty(item.note) ? { note: item.note as string } : {}),
			})),
			toDispatch: dispatch.map((item) => ({
				file: item.file as string,
				...(nonEmpty(item.reason) ? { reason: item.reason as string } : {}),
				route: item.route as TriageRoute,
				...(nonEmpty(item.triage_reason) ? { triageReason: item.triage_reason as string } : {}),
			})),
		},
	};
}
