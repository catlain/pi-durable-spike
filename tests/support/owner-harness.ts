// owner / worker / gate 测试夹具（change durable-router-owner-worker §4a；任务 4.6 / 3.10 修订：owner 回报
// 四形态 + 两步回报法）。
// 形态对齐 router-harness.ts（手动钟 + MemoryStorage + faux 路由 + ensureRouterSession），
// 补充 owner / worker 会话的 faux 分流、工具调用响应、transcript 读取与两步回报法：
// - makeRoute：router 会话请求回分类 / 裁决 JSON（ruling / scan 闭包，测试可中途切换）；owner 任务书（含「派单」）
//   → ownerResponse 闭包；其余（worker 任务书 brief、裁决输入、答复转交）→ workerAnswer。
// - toolCallOf：owner 工具调用响应（fauxToolCall + stopReason toolUse，22 例 host 部分同构）。
// - transcriptText：会话条目文本拼接（旧→新）。
// - ownerReport / requestOnce：两步回报法——让 owner 的 report_to_router 调用发生在 router 已 sleeping 的确定
//   时点（回报会投 GateRequest 信号提前唤醒 router；回报落在 router 运行期会让后续轮次随竞态漂移）。
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { RouterDoc, type DispatchRecord } from "../../durable-ext/router-doc";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./faux-chat";
import { rulingApprove, type RulingToolArgs } from "./ruling-fixtures";
import {
	awaitSleepingRound,
	context,
	armRoute,
	type RouterOpened,
	type SleepingState,
} from "./router-harness";

export type OwnerHarness = Awaited<ReturnType<typeof import("./router-harness").openRouterHarness>>;

/** owner 响应函数的单参形态（FauxResponseFactory 首参/返回类型派生；零参箭头函数兼容）。 */
export type OwnerResponseFactory = (context: Parameters<FauxResponseFactory>[0]) => ReturnType<FauxResponseFactory>;

/** report_to_router 的工具入参（owner-report.ts 参数面：status / summary 必填，其余可选）。 */
export type OwnerReport = Readonly<Record<string, string | boolean | readonly string[]>>;

/** 第一轮扫描的 faux 回答（四分类三条，仅 c.md 派单：to_dispatch 由 router 给出，design D11 修订；批 R1 起 each 项带分诊 route，design D15 ①）。 */
export const CLASSIFICATIONS_JSON = `四分类完成。
\`\`\`json
{
	"classifications": [
		{ "file": "a.md", "category": "resolved", "note": "已由其他工作覆盖" },
		{ "file": "b.md", "category": "has_change", "change": "durable-x", "note": "已有 change 推进中" },
		{ "file": "c.md", "category": "needs_dispatch", "note": "无人认领" }
	],
	"to_dispatch": [
		{ "file": "c.md", "reason": "无人认领且开工条件齐备", "route": "change", "triage_reason": "涉及多文件协调，需方案评审" }
	]
}
\`\`\``;

/** owner 工具调用响应（fauxToolCall + stopReason toolUse，22 例 host 部分同构）。args 约束 JsonObject 可赋值形态。 */
export function toolCallOf(name: string, args: OwnerReport): OwnerResponseFactory {
	return () => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

/** owner 首响（纯文本，不回报）：两步回报法第一步的 ownerResponse.current。 */
export const OWNER_HOLD: OwnerResponseFactory = () => fauxAssistantMessage("先读条目全文，稍后请示。");

/**
 * 全局路由：按最后一条非 system 消息分流——扫描 / 阶段请示 / owner 任务书（含「派单」，响应取
 * ownerResponse.current 闭包，测试中途可切换）/ 其余（worker 任务书 brief、裁决输入、答复转交 → workerAnswer）；
 * 工具结果（toolResult）回确认文本让 run 收口。ruling / scan 缺省 = 放行裁决 / CLASSIFICATIONS_JSON。
 * ruling.current 批 T 6.20（design D17）起为 submit_ruling 工具参数对象（回 fauxToolCall，工具内校验合格写
 * doc.ruling，gate 相位读 doc）；字符串 = 纯文本收尾不提交裁决（doc 无本轮 ruling，相位留痕路径）。
 */
export function makeRoute(
	ownerResponse: { current: OwnerResponseFactory },
	workerAnswer: string,
	ruling: { current: RulingToolArgs | string } = { current: rulingApprove() },
	scan: { current: string } = { current: CLASSIFICATIONS_JSON },
): FauxResponseStep {
	return (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("轮扫描")) return fauxAssistantMessage(scan.current);
		// 阶段请示（「向你请示」）、done 完成检查（「完成检查 · 第 N 轮」，批 R1 done 为请示）与阶段命令
		// （「【阶段命令 · 第 N 轮】」，批 R2 任务 6.11）的分流标记，且须排在「派单」之前：gate 输入含
		// 「（第 N 轮派单）」，排在后面会被当成 owner 任务书；提交失败投回（「提交失败 · 第 N 轮」）
		// 不等结算、后续重试走 gate 分流，落入兑底即可
		if (text?.includes("向你请示") || text?.includes("完成检查") || text?.includes("【阶段命令")) {
			const step = ruling.current;
			if (typeof step === "string") return fauxAssistantMessage(step); // 不提交裁决：doc 无本轮 ruling
			return fauxAssistantMessage([fauxToolCall("submit_ruling", step as never)], { stopReason: "toolUse" });
		}
		if (text?.includes("派单")) return ownerResponse.current(request);
		return fauxAssistantMessage(workerAnswer);
	};
}

/** 会话条目里的全部文本（旧→新拼接；测试断言用）。assistant 应答的 content 是数组（text 部件），一并拼接。 */
export async function transcriptText(harness: Harness, conversationId: ConversationId): Promise<string> {
	const conv = await harness.conversation(conversationId, context);
	const page = await conv!.entries({}, 200, undefined, context);
	return page.items
		.map((entry) => {
			const message = (entry as { model?: readonly { content?: unknown }[] }).model?.[0];
			if (message === undefined) return "";
			if (typeof message.content === "string") return message.content;
			return (message.content as readonly { type?: string; text?: string }[])
				.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
				.join("");
		})
		.filter((text) => text !== "")
		.join("\n");
}

/**
 * 两步回报法第二步（design D13 ①）：把 ownerResponse.current 切成 report_to_router 工具调用，再给 owner 会话投一条
 * 输入触发本轮 run；返回时工具已执行完毕（请示落库、GateRequest 信号已投递）。前提：owner 已收到任务书且 router
 * 常驻任务 sleeping（第一步 = 以 OWNER_HOLD 作 ownerResponse 派单后 awaitSleepingRound(…, 2)）。同一 owner 多次
 * 回报按分派记录的 reportSeq 换 requestId（去重按 conversation 作用域，同 requestId 不会触发新 run）。
 */
export async function ownerReport(
	opened: RouterOpened,
	file: string,
	report: OwnerReport,
	ownerResponse: { current: OwnerResponseFactory },
): Promise<void> {
	const doc = await opened.harness.snapshot(RouterDoc, context);
	const record = doc?.dispatches[file];
	if (record === undefined) throw new Error(`no dispatch record for ${file}`);
	ownerResponse.current = toolCallOf("report_to_router", report);
	const owner = (await opened.harness.conversation(record.ownerConversationId, context))!;
	const submission = await owner.submit(
		{
			type: "input",
			content: `【派单 · 续】就条目 ${file} 调用 report_to_router 向 router 回报 / 请示。`,
			requestId: `test:owner-report:${file}:${(record.reportSeq ?? 0) + 1}`,
			whenBusy: "followUp",
		},
		context,
	);
	await submission.wait(context);
}

/**
 * 一次完整的阶段请示（任务 3.10 测试形态）：第 1 轮派单（owner 首响纯文本）→ router sleeping（第 2 轮）→ 两步法
 * 调 report_to_router → GateRequest 信号提前唤醒 router → gate 裁决 → 回睡（第 3 轮 sleeping，until = 原定下一轮
 * 扫描时刻）。返回裁决后的分派记录与派单轮 / 请示轮结束时的 sleeping 态（断言周期不被打乱用）。
 */
export async function requestOnce(
	opened: RouterOpened,
	report: OwnerReport,
	ruling: { current: RulingToolArgs | string } = { current: rulingApprove() },
	file = "c.md",
): Promise<{ readonly record: DispatchRecord | undefined; readonly before: SleepingState; readonly after: SleepingState }> {
	const ownerResponse = { current: OWNER_HOLD };
	armRoute(opened, makeRoute(ownerResponse, "收到。", ruling));
	const before = await awaitSleepingRound(opened.harness, opened.taskId, 2);
	await ownerReport(opened, file, report, ownerResponse);
	const after = await awaitSleepingRound(opened.harness, opened.taskId, 3);
	const doc = await opened.harness.snapshot(RouterDoc, context);
	return { record: doc?.dispatches[file], before, after };
}
