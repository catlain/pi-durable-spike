// PR 审查相位的 faux 路由与生命周期 gh 假面（change durable-pr-review-gate 批 D2 任务 4.3——
// archiveRoute 同构新写，不抽公共：命令标记 / findings 写入 / 裁决语境各有口径）。
// prReviewRoute：「【PR 审查」标记 → 裁决应答（对象 = submit_ruling 工具调用 / 字符串 = 纯文本不提交）；
// options.findings 提供时把 findings JSON 写入命令文本给定的路径（程序侧结算读它——design D3 findings 通道）。
// fakePrReviewViewGh / fakePrReviewActionGh：审查集成的全链状态机假面（共享闭包状态）——对账 view 与
// 审查 view 双查询形态分流；merge 调用成功后对账 view 翻 MERGED（复调对账读到终态——真实 gh 的合并后态）。
// 隔离纪律：假面只记录调用入参，绝不真实 gh / git / npm；findings 写入 cmdTargets 给定的临时路径（mkdtemp
// 临时目录，流程模块 finally rmSync 清理）。
import { writeFileSync } from "node:fs";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./faux-chat";
import type { GhRunner } from "../../durable-ext/router-pr-types";
import type { RulingToolArgs } from "./ruling-fixtures";

/** 命令文本里 findings 落盘路径的提取（非贪婪到 findings.json 止——与 pr-review-gate-testkit 同形）。 */
export function findingsPathOf(content: string): string | undefined {
	const match = /写入文件 (.+?findings\.json)/.exec(content);
	return match?.[1];
}

/**
 * 审查命令命中后的应答构造（纯函数单源——prReviewRoute 与组合路由共用；FauxResponseStep 联合含
 * AssistantMessage 不可调用形态，route 复用走本函数而非调用 route 返回值）。
 */
function prReviewResponse(
	ruling: RulingToolArgs | string,
	options: { readonly findings?: object | string },
	text: string,
): ReturnType<typeof fauxAssistantMessage> {
	const path = findingsPathOf(text);
	if (path !== undefined && options.findings !== undefined) {
		writeFileSync(path, typeof options.findings === "string" ? options.findings : JSON.stringify(options.findings), "utf-8");
	}
	if (typeof ruling === "string") return fauxAssistantMessage(ruling);
	return fauxAssistantMessage([fauxToolCall("submit_ruling", ruling as never)], { stopReason: "toolUse" });
}

/** 审查命令的 faux 路由（archiveRoute 同构；findings 由 route 在命令应答前写入——router 写文件的模拟）。 */
export function prReviewRoute(
	ruling: RulingToolArgs | string,
	options: { readonly findings?: object | string } = {},
): FauxResponseStep {
	return async (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("【PR 审查")) return prReviewResponse(ruling, options, text);
		return fauxAssistantMessage("收到。");
	};
}

/**
 * 审查 + 归档的组合路由（approve 全链用例：同轮先审查命令、复调后归档命令——faux 队列按请求顺序消费，
 * 单一 route 按命令标记分流；均不命中回确认文本）。
 */
export function prReviewWithArchiveRoute(
	review: RulingToolArgs | string,
	archive: RulingToolArgs | string,
	options: { readonly findings?: object | string } = {},
): FauxResponseStep {
	return async (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("【合并后归档")) {
			if (typeof archive === "string") return fauxAssistantMessage(archive);
			return fauxAssistantMessage([fauxToolCall("submit_ruling", archive as never)], { stopReason: "toolUse" });
		}
		if (text?.includes("【PR 审查")) return prReviewResponse(review, options, text);
		return fauxAssistantMessage("收到。");
	};
}

/** 生命周期 gh 假面的共享状态（merge 后对账 view 翻 MERGED；close 后翻 CLOSED——真实 gh 的处置后态）。 */
export type ReviewLifecycle = {
	/** merge 成功调用后的对账态翻转标记（断言合并确实发生过）。 */
	merged: boolean;
	/** close 调用后的对账态翻转标记。 */
	closed: boolean;
};

/**
 * 对账 + 审查双查询的 view 假面：`--json state,mergedAt,mergeCommit,mergeable` → 按生命周期返回
 * OPEN / MERGED / CLOSED；`--json number,files,headRefOid` → 审查准备事实（number / head OID / files，
 * 真 gh 同形 [{path}]）。merge / close 未发生时恒 OPEN（无痕迹夹具的初态）。
 */
export function fakePrReviewViewGh(
	lifecycle: ReviewLifecycle,
	options: {
		readonly files?: readonly string[];
		readonly calls?: string[];
		/** 对账 view 的 mergeable 返回值（不传 = 字段缺失，非冲突口径）；CONFLICTING 用于「不进审查」用例。 */
		readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	} = {},
): GhRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (args.some((arg) => arg.includes("number,files,headRefOid"))) {
			const files = (options.files ?? ["git/github.com/catlain/docs/agent/x.md"]).map((path) => ({ path }));
			return {
				stdout: JSON.stringify({ number: 33, headRefOid: "a".repeat(40), files }),
				stderr: "",
			};
		}
		if (args.some((arg) => arg.includes("state,mergedAt,mergeCommit"))) {
			if (lifecycle.merged) {
				return { stdout: JSON.stringify({ state: "MERGED", mergedAt: "2027-01-02T10:00:00Z", mergeCommit: { oid: "c".repeat(40) } }), stderr: "" };
			}
			if (lifecycle.closed) {
				return { stdout: JSON.stringify({ state: "CLOSED" }), stderr: "" };
			}
			return { stdout: JSON.stringify({ state: "OPEN", mergeable: options.mergeable }), stderr: "" };
		}
		return { stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
	};
}

/** merge / close / comment 的处置假面：成功调用翻转生命周期状态（对账 view 随之读终态）；记录全部 args。
 * mergeFailTimes：前 N 次 merge 抛 mergeError（缺省永抛；1 = 仅首跳失败——合并失败下轮重审用例）。 */
export function fakePrReviewActionGh(
	lifecycle: ReviewLifecycle,
	options: {
		readonly calls?: string[];
		readonly mergeError?: string;
		readonly mergeFailTimes?: number;
		readonly closeError?: string;
	} = {},
): GhRunner {
	let mergeAttempts = 0;
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (args[1] === "view") {
			// mergePrSquash 的 head OID 锁重取（--json headRefOid）——与审查 view 假面同一夹具 OID
			return { stdout: JSON.stringify({ headRefOid: "a".repeat(40) }), stderr: "" };
		}
		if (args[1] === "merge") {
			mergeAttempts += 1;
			const shouldFail = options.mergeError !== undefined && mergeAttempts <= (options.mergeFailTimes ?? Number.POSITIVE_INFINITY);
			if (shouldFail) throw new Error(options.mergeError);
			lifecycle.merged = true;
			return { stdout: "merged\n", stderr: "" };
		}
		if (args[1] === "close") {
			if (options.closeError !== undefined) throw new Error(options.closeError);
			lifecycle.closed = true;
			return { stdout: "closed\n", stderr: "" };
		}
		return { stdout: "", stderr: "" };
	};
}
