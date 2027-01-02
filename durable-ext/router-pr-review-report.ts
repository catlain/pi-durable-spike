// PR 审查报告落盘面（change durable-pr-review-gate 任务 4.2，design D3 / D7）：审查报告持久目录
// `~/.pi/durable/pr-reviews/`（DURABLE_DATA_DIR 派生单源，paths.ts 任务 2.1）+ 文件名
// `pr-<repo>-<number>-<YYYYMMDD-HHmmss>.md`（design D7）。从流程模块拆出（shepherd 200 行阈值，
// 先例 router-pr-gate-seams.ts）：路径派生 / 报告写盘 / findings 读取与摘录在此，流程编排归
// router-pr-review-gate.ts。
// 全部 IO 在 durable commit 外执行（Design Note §7「commit 回调内禁 IO」——调用方在 commit 前落盘、
// commit 内只写 reportPath 字符串）。目录 mkdir recursive（首写自建，不预建）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DURABLE_DATA_DIR } from "./paths.ts";

/** 审查报告子目录（design D7：DURABLE_DATA_DIR 下 pr-reviews/，不随 worktree 清理丢）。 */
const DEFAULT_REPORTS_DIR = join(DURABLE_DATA_DIR, "pr-reviews");

let reportsDir = DEFAULT_REPORTS_DIR;

/** 测试注入报告目录（隔离纪律：测试绝不写真实 ~/.pi/durable/）；传 undefined 恢复生产目录。 */
export function setReportsDir(next?: string): void {
	reportsDir = next ?? DEFAULT_REPORTS_DIR;
}

/**
 * pv-reviewer 的 findings JSON 形态（/pr-review §2 输出契约：{verdict, findings: [...]}，零发现是
 * 合法 verdict；宽松解析——逐字段形状校验，不符的字段不采信）。
 */
export type PrReviewFindings = {
	readonly verdict: "approve" | "reject";
	readonly findings: readonly PrReviewFinding[];
};

export type PrReviewFinding = {
	readonly severity: "Critical" | "Warning";
	readonly file: string;
	readonly line: string;
	readonly issue: string;
	readonly evidence: string;
};

/** 审查报告路径（design D7 文件名约定；number 缺省（极端态）以 0 占位——路径唯一性靠时间戳保）。 */
export function prReviewReportPath(repo: string, number: number | undefined, at: number): string {
	// YYYYMMDD-HHmmss（UTC）：toISOString 去 - : T 后前 14 位
	const stamp = new Date(at)
		.toISOString()
		.replace(/[-:T]/g, "")
		.slice(0, 14);
	return join(reportsDir, `pr-${repo}-${number ?? 0}-${stamp.slice(0, 8)}-${stamp.slice(8)}.md`);
}

/** 报告落盘（mkdir recursive + write；异常由调用方留痕——报告写失败不阻断写回，痕迹缺 reportPath）。 */
export function writePrReviewReport(path: string, content: string): { ok: boolean; text: string } {
	try {
		mkdirSync(reportsDir, { recursive: true });
		writeFileSync(path, content, "utf-8");
		return { ok: true, text: path };
	} catch (error) {
		return { ok: false, text: String(error) };
	}
}

/**
 * 读取 router 落盘的 findings 文件（流程结算时消费：报告正文 / reject comment / Warning comment 的
 * 全文来源；读不到 / JSON 非法 / 形状不符 → undefined，调用方退化仅 ruling reason 并留痕注明）。
 */
export function readPrReviewFindings(path: string): PrReviewFindings | undefined {
	if (!existsSync(path)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
	const raw = parsed as { verdict?: unknown; findings?: unknown };
	if (raw.verdict !== "approve" && raw.verdict !== "reject") return undefined;
	if (!Array.isArray(raw.findings)) return undefined;
	const findings: PrReviewFinding[] = [];
	for (const item of raw.findings) {
		const f = item as Partial<PrReviewFinding>;
		if (f.severity !== "Critical" && f.severity !== "Warning") continue;
		if (typeof f.issue !== "string" || f.issue === "") continue;
		findings.push({
			severity: f.severity,
			file: typeof f.file === "string" ? f.file : "",
			line: typeof f.line === "string" || typeof f.line === "number" ? String(f.line) : "",
			issue: f.issue,
			evidence: typeof f.evidence === "string" ? f.evidence : "",
		});
	}
	return { verdict: raw.verdict, findings };
}

/** 一条 finding 的逐条摘录行（报告 / comment 通用形态：severity file:line issue（证据：…））。 */
function findingLine(f: PrReviewFinding): string {
	const where = [f.file, f.line].filter((part) => part !== "").join(":");
	return `- ${f.severity}${where === "" ? "" : ` ${where}`}：${f.issue}${f.evidence === "" ? "" : `（证据：${f.evidence}）`}`;
}

/** Critical 逐条全文（reject 的 close comment 用；无 Critical 返回空串）。 */
export function criticalText(findings: PrReviewFindings | undefined): string {
	return (findings?.findings ?? [])
		.filter((f) => f.severity === "Critical")
		.map(findingLine)
		.join("\n");
}

/** Warning 逐条全文（approve 的 comment 留痕用；无 Warning 返回空串——不调 commentPr）。 */
export function warningText(findings: PrReviewFindings | undefined): string {
	return (findings?.findings ?? [])
		.filter((f) => f.severity === "Warning")
		.map(findingLine)
		.join("\n");
}

/**
 * 报告正文（design D7 / D3：verdict + reason + findings 全文 + PR 清单与门禁摘要；findings 读不到时
 * 退化仅 ruling reason 并在报告内注明——报告持久可查是底线，全文缺失要可见）。
 */
export function buildPrReviewReport(input: {
	readonly file: string;
	readonly round: number;
	readonly verdict: "approve" | "reject";
	readonly reason: string;
	readonly findings: PrReviewFindings | undefined;
	readonly findingsReadNote: string | undefined;
	readonly prLines: readonly string[];
	readonly at: number;
}): string {
	const critical = criticalText(input.findings);
	const warning = warningText(input.findings);
	const lines = [
		`# PR 审查报告 — 条目 ${input.file}（第 ${input.round} 轮）`,
		"",
		`- 时间：${new Date(input.at).toISOString()}`,
		`- verdict：${input.verdict}`,
		`- 裁决 reason：${input.reason}`,
		`- 门禁：绿（程序侧实跑通过）`,
		"- PR 清单：",
		...input.prLines.map((line) => `  ${line}`),
		"",
	];
	if (input.findings === undefined) {
		lines.push(`> findings 文件未取到${input.findingsReadNote === undefined ? "" : `（${input.findingsReadNote}）`}——报告仅承载裁决 reason，Critical / Warning 全文缺失。`);
	}
	if (critical !== "") lines.push("## Critical", "", critical, "");
	if (warning !== "") lines.push("## Warning", "", warning, "");
	if (critical === "" && warning === "" && input.findings !== undefined) lines.push("（零发现）");
	return lines.join("\n");
}
