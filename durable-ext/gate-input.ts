// gate phase 的输入文本组装（change durable-router-owner-worker §3：任务 3.10，design D6 / D13；
// 批 R1 任务 6.10 增 done 完成检查分支，design D15 ④）。
// 从 router-gate.ts 拆出（shepherd 200 行阈值；与 scan-input.ts 同构——「给 router 会话看什么」归输入组装，
// 裁决流程归 router-gate.ts）。三类文本：
// - gateInput：router 会话的裁决输入（请示类型 / 阶段 / 摘要 / 产物 / 问题 + 上次裁决 + 输出契约
//   GATE_CONTRACT——契约与解析在 gate-contract.ts；done 请示 = 完成检查请求，approve 必须附提交计划）；
// - rulingInput：approve / reject 裁决投 owner 的输入（ask_user 不投 owner，走问用户通道与答复转交；
//   done 检查的 approve 不投 owner——程序直接执行提交并收口；done 的 reject 投回 owner 补正后再次回报）。
import type { DispatchRecord, GateRequestRecord, GateRequestKind } from "./dispatch-record.ts";
import { GATE_CONTRACT, type GateRuling } from "./gate-contract.ts";

/** 请示的一句话描述（落盘问题的兜底文案用）。 */
export function describeGate(gate: GateRequestRecord | undefined): string {
	if (gate === undefined) return "未注明";
	return [gate.kind, gate.stage, gate.summary].filter((part) => part !== undefined && part !== "").join(" · ");
}

/** 请示事实段（gate / done 两类输入共用；阶段命令输入 router-stage-gate.ts 同样复用）。 */
export function gateFacts(round: number, file: string, record: DispatchRecord): string[] {
	const gate = record.gate;
	const lines = [
		`- 条目：${file}（第 ${record.round} 轮派单）`,
		`- 请示类型：${gate?.kind ?? "未注明"}`,
	];
	if (gate?.stage !== undefined) lines.push(`- 阶段：${gate.stage}`);
	if (gate?.summary !== undefined) lines.push(`- owner 摘要：${gate.summary}`);
	if (gate?.artifacts !== undefined && gate.artifacts.length > 0) {
		lines.push(`- 产物：${gate.artifacts.join("；")}`);
	}
	if (gate?.question !== undefined) lines.push(`- owner 附带的问题：${gate.question}`);
	const previous = record.ruling;
	if (previous !== undefined) {
		lines.push(`- 上一次裁决（请示 #${previous.seq}）：${previous.decision}——${previous.reason}`);
	}
	return lines;
}

/** router 会话的裁决输入（requestId `router:gate:<file>:<seq>:<round>`，带轮次的理由见 router-gate.ts 提交处）。 */
export function gateInput(round: number, file: string, record: DispatchRecord): string {
	if (record.gate?.kind === "done") return doneGateInput(round, file, record);
	const lines = [
		`【阶段请示 · 第 ${round} 轮】owner 就 backlog 条目 ${file} 向你请示，请先核对产物再裁决。`,
		...gateFacts(round, file, record),
	];
	return `${lines.join("\n")}\n\n${GATE_CONTRACT}`;
}

/**
 * 完成检查输入（批 R1 任务 6.10，design D15 ④）：owner 回报 done = 请 router 检查产物。router 看 diff /
 * 跑验证 / 必要时派 pv-reviewer 单册核对后裁决：approve 必须附提交计划（commit.files 只列本条目产物、
 * message 是提交说明——提交由程序执行）；reject 写清缺什么、要补什么（理由投回 owner 补正后再次回报）。
 */
function doneGateInput(round: number, file: string, record: DispatchRecord): string {
	const lines = [
		`【完成检查 · 第 ${round} 轮】owner 回报 backlog 条目 ${file} 已完成，请你核对产物后裁决能否收口。`,
		...gateFacts(round, file, record),
		"- 核对方法：查看改动产物（读文件 / 跑验证命令），必要时经 subagent 派 pv-reviewer 单册审查；不以 owner 自述为据。",
		"- approve 时必须附提交计划（输出契约的 commit 字段）：files 只列本条目产物的绝对路径（排除他方在途改动），message 是提交说明——提交由程序按计划执行，你不运行 git。",
		"- reject 时 reason 写清缺什么、要补什么（理由会投回 owner 补正后再次回报 done）。",
	];
	return `${lines.join("\n")}\n\n${GATE_CONTRACT}`;
}

/** 裁决投 owner 的输入文本（approve / reject；requestId `router:ruling:<file>:<seq>`）。 */
export function rulingInput(file: string, ruling: GateRuling, gateKind?: GateRequestKind): string {
	const head = ruling.decision === "approve" ? "放行" : "打回";
	const lines = [
		`【router 裁决 · ${head}】你对条目 ${file} 的阶段请示已被 router 裁决：${ruling.decision}。`,
		`理由：${ruling.reason}`,
	];
	if (ruling.next !== undefined) lines.push(`下一步：${ruling.next}`);
	lines.push(
		gateKind === "done"
			? "按理由补正后，再次经 report_to_router（status=done）回报完成检查；不要跳到下一阶段。"
			: ruling.decision === "approve"
				? "按「下一步」推进；完成下一阶段后照常经 report_to_router 请示。"
				: "按理由补正后，对同一阶段再次经 report_to_router 请示；不要跳到下一阶段。",
	);
	return lines.join("\n");
}
