// 扫描回答夹具（change durable-router-owner-worker 测试支撑；批 R1 从 router-dispatch-cap.test.ts 拆出，
// shepherd 200 行阈值：cap 与 refill 两个测试文件共用同一组扫描回答）。
// 每项 to_dispatch 带分诊 route / triage_reason（批 R1 任务 6.9，design D15 ①）。
// 批 T 任务 6.18（design D17）：扫描结论改为经 submit_scan_result 提交、程序只读 doc.scanSubmission——
// 集成测试不再喂「回答末尾 JSON 文本」，改以提交形态（ScanSubmissionRecord）直接写入 doc（openRouterHarness
// 的 scanSubmission 选项 / writeScanSubmission）；*_JSON 文本常量保留仅供 system 消息类断言（文本不再被解析）。
import type { ClassificationEntry, ScanSubmissionRecord, ToDispatchEntry } from "../../durable-ext/scan-contract";

/** 三条候选全部 needs_dispatch，to_dispatch 为 a → b → c（上限 1 时只有 a.md 应派单）。 */
export const THREE_NEEDS_DISPATCH = `四分类完成。
\`\`\`json
{
	"classifications": [
		{ "file": "a.md", "category": "needs_dispatch", "note": "无人认领甲" },
		{ "file": "b.md", "category": "needs_dispatch", "note": "无人认领乙" },
		{ "file": "c.md", "category": "needs_dispatch", "note": "无人认领丙" }
	],
	"to_dispatch": [
		{ "file": "a.md", "reason": "开工条件齐备", "route": "quick_fix", "triage_reason": "单文件可本地验证" },
		{ "file": "b.md", "reason": "次之", "route": "change", "triage_reason": "涉及跨文件协调" },
		{ "file": "c.md", "reason": "再次", "route": "change", "triage_reason": "涉及跨文件协调" }
	]
}
\`\`\``;

/** 收口后的分类输入（owner 报 done 后问题已解决）：a.md 判 resolved，b / c 仍未解决。 */
export const RESOLVED_INPUT = `四分类完成。
\`\`\`json
{
	"classifications": [
		{ "file": "a.md", "category": "resolved", "note": "已修复" },
		{ "file": "b.md", "category": "needs_dispatch", "note": "无人认领乙" },
		{ "file": "c.md", "category": "needs_dispatch", "note": "无人认领丙" }
	],
	"to_dispatch": [
		{ "file": "b.md", "reason": "次之", "route": "change", "triage_reason": "涉及跨文件协调" },
		{ "file": "c.md", "reason": "再次", "route": "change", "triage_reason": "涉及跨文件协调" }
	]
}
\`\`\``;

/** 提交形态夹具（6.18）：round 由写入方定（openRouterHarness 传 1，writeScanSubmission 现取 doc.round）。 */
export type ScanSubmissionPayload = Pick<ScanSubmissionRecord, "classifications" | "toDispatch">;

/** 与 CLASSIFICATIONS_JSON 同内容的提交形态：a resolved / b has_change / c needs_dispatch，派 c.md。 */
export const CLASSIFICATIONS_SUBMISSION: ScanSubmissionPayload = {
	classifications: [
		{ file: "a.md", category: "resolved", note: "已由其他工作覆盖" },
		{ file: "b.md", category: "has_change", change: "durable-x", note: "已有 change 推进中" },
		{ file: "c.md", category: "needs_dispatch", note: "无人认领" },
	] satisfies ClassificationEntry[],
	toDispatch: [
		{ file: "c.md", reason: "无人认领且开工条件齐备", route: "change", triageReason: "涉及多文件协调，需方案评审" },
	] satisfies ToDispatchEntry[],
};

/** 与 THREE_NEEDS_DISPATCH 同内容的提交形态：三条全 needs_dispatch，派单顺序 a → b → c。 */
export const THREE_NEEDS_DISPATCH_SUBMISSION: ScanSubmissionPayload = {
	classifications: [
		{ file: "a.md", category: "needs_dispatch", note: "无人认领甲" },
		{ file: "b.md", category: "needs_dispatch", note: "无人认领乙" },
		{ file: "c.md", category: "needs_dispatch", note: "无人认领丙" },
	] satisfies ClassificationEntry[],
	toDispatch: [
		{ file: "a.md", reason: "开工条件齐备", route: "quick_fix", triageReason: "单文件可本地验证" },
		{ file: "b.md", reason: "次之", route: "change", triageReason: "涉及跨文件协调" },
		{ file: "c.md", reason: "再次", "route": "change", triageReason: "涉及跨文件协调" },
	] satisfies ToDispatchEntry[],
};

/** 与 RESOLVED_INPUT 同内容的提交形态：a.md 已解决，b / c 仍未解决、顺序 b → c。 */
export const RESOLVED_SUBMISSION: ScanSubmissionPayload = {
	classifications: [
		{ file: "a.md", category: "resolved", note: "已修复" },
		{ file: "b.md", category: "needs_dispatch", note: "无人认领乙" },
		{ file: "c.md", category: "needs_dispatch", note: "无人认领丙" },
	] satisfies ClassificationEntry[],
	toDispatch: [
		{ file: "b.md", reason: "次之", route: "change", triageReason: "涉及跨文件协调" },
		{ file: "c.md", reason: "再次", route: "change", triageReason: "涉及跨文件协调" },
	] satisfies ToDispatchEntry[],
};

/** 单条 needs_dispatch 条目的提交形态（flip / guard 等单条目夹具用）。 */
export function singleNeedsDispatchSubmission(fileName: string): ScanSubmissionPayload {
	return {
		classifications: [{ file: fileName, category: "needs_dispatch", note: "无人认领" }] satisfies ClassificationEntry[],
		toDispatch: [
			{ file: fileName, reason: "无人认领且开工条件齐备", route: "change", triageReason: "涉及多文件" },
		] satisfies ToDispatchEntry[],
	};
}

/** 首轮提交（round = 1，resume 前注入用；submittedAt 取 0——时刻不参与断言）。 */
export function firstRoundSubmission(payload: ScanSubmissionPayload = CLASSIFICATIONS_SUBMISSION): ScanSubmissionRecord {
	return { ...payload, round: 1, submittedAt: 0 };
}
