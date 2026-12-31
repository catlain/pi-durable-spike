// owner 任务书文本组装与派单候选校验（change durable-router-owner-worker：design D6 / D11 / D15 ①）。
// 从 router-dispatch.ts 拆出（shepherd 200 行阈值；「给 owner 会话看什么」与「router 选择如何被程序校验」
// 归本文件，派单流程归 router-dispatch.ts）。批 R1 任务 6.9：任务书携带分诊 route 与理由
// （design D15 ①：分诊归 router——owner 只执行，读完条目全文认为判错经 needs_user 请改判，不自行改道）。
import type { ClassificationEntry, ToDispatchEntry, TriageRoute } from "./scan-contract.ts";
import { backlogEntryPaths } from "./scan-input.ts";

/** ROUTE_LABEL：分诊 route 的一句话说明（任务书内告知 owner 该怎么执行）。 */
const ROUTE_LABEL: Record<TriageRoute, string> = {
	quick_fix: "快速修复：直接在本会话内完成修改与验证，完成后回报 done（report_to_router status=done），不创建 openspec change。",
	change: "变更：按 openspec 标准流程分阶段推进（explore 可选 → propose → apply），propose / apply 完成经 report_to_router 请示 router（explore 不设门，完成直接进 propose）；review / verify / archive 归 router。",
};

/**
 * 任务书（design D6 / D11 / D15 ①：带 router 的派单理由、判定备注、分诊 route 与理由、条目绝对路径；
 * owner 只看得到它和条目全文）。
 */
export function dispatchBrief(
	round: number,
	file: string,
	cwd: string,
	route: TriageRoute,
	note?: string,
	reason?: string,
	triageReason?: string,
): string {
	const lines = [`【派单 · 第 ${round} 轮】请处理 backlog 条目 ${file}。`];
	if (reason !== undefined) lines.push(`router 派单理由：${reason}`);
	if (note !== undefined) lines.push(`router 判定备注：${note}`);
	lines.push(`router 分诊：${route}——${ROUTE_LABEL[route]}`);
	if (triageReason !== undefined) lines.push(`分诊理由：${triageReason}`);
	const paths = backlogEntryPaths(cwd, file);
	lines.push(
		`条目文件（用 read 读取）：${paths.length === 1 ? paths[0] : `两层同名或未找到，请核对：${paths.join(" 或 ")}`}`,
	);
	lines.push(
		"读完条目全文后按上述分诊推进；若你认为分诊判错（如快速修复低估了改动面），以 needs_user 请 router 改判，不要自行改道；propose / apply 完成经 report_to_router 请示 router（explore 不设门不请示），裁决放行后再进下一阶段。",
	);
	return lines.join("\n");
}

/** 留痕通道的最小接口（避免依赖 router-dispatch.ts 的 LoopRuntime——后者引用本文件，会构成环）。 */
export type ReportSink = {
	report: (error: Error) => void;
};

/**
 * 派单候选守卫收集（design D11 修订 + 任务 6.9；批 T 任务 6.18 改输入，design D17）：顺序 = 提交
 * 参数里的 to_dispatch（最该派 → 最不该派，已由 validateScanSubmission 保证字段合法、file 属本轮
 * needs_dispatch、不重复、全覆盖）；本函数是 dispatch 相位的防御纵深——提交时点之后盘面可能变化，
 * 这里按当下盘面再校验：未列入 / 越界的条目不派并留痕。批 T 任务 6.17（design D16 ④）：
 * inProgressFiles 非空时增一条确定性校验——在途条目不派：file 在本轮 in_progress 文件集里 → 剔除
 * 并留痕「条目 in_progress（已有人承接），不派」（提交时点 open、dispatch 时点已被翻在途的真实窗口）。
 * to_dispatch 缺省（undefined，老调用形态防御）→ 返回 undefined（本轮不派单）。
 */
export function collectDispatchCandidates(
	round: number,
	needs: ClassificationEntry[],
	toDispatch: readonly ToDispatchEntry[] | undefined,
	report: ReportSink,
	inProgressFiles?: ReadonlySet<string>,
): ToDispatchEntry[] | undefined {
	if (needs.length === 0) return [];
	if (toDispatch === undefined) return undefined;
	const needFiles = new Set(needs.map((item) => item.file));
	const seen = new Set<string>();
	const candidates: ToDispatchEntry[] = [];
	const foreign: string[] = [];
	const inProgressBlocked: string[] = [];
	for (const entry of toDispatch) {
		if (!needFiles.has(entry.file)) {
			foreign.push(entry.file);
			continue;
		}
		if (inProgressFiles?.has(entry.file)) {
			// 在途不派（design D16 ④）：条目已被别的会话承接，误派会在同一文件上撞车
			inProgressBlocked.push(entry.file);
			continue;
		}
		if (seen.has(entry.file)) continue;
		seen.add(entry.file);
		candidates.push(entry);
	}
	const missing = [...needFiles].filter((file) => !seen.has(file));
	if (foreign.length > 0) {
		report.report(new Error(`router 第 ${round} 轮 to_dispatch 含非本轮 needs_dispatch 条目 [${foreign.join(", ")}],不派`));
	}
	if (inProgressBlocked.length > 0) {
		report.report(
			new Error(
				`router 第 ${round} 轮 to_dispatch 含 in_progress 条目 [${inProgressBlocked.join(", ")}]（已有人承接），不派`,
			),
		);
	}
	if (missing.length > 0) {
		report.report(new Error(`router 第 ${round} 轮 needs_dispatch 条目未列入 to_dispatch [${missing.join(", ")}],本轮不派`));
	}
	return candidates;
}
