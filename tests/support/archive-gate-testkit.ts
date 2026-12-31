// 归档链路的测试夹具（change durable-router-pr-gate 批 F §5；形态同 pr-reconcile-testkit.ts——shepherd
// 200 行阈值单列文件。归档链路的默认注入（setArchiveGh 假面）随 openRouterHarness 的
// installDefaultPrReconcileFakes 统一装；本文件提供归档专属的定制面与领域夹具单源）。
// 隔离纪律（任务书硬约束）：假面只记录调用入参，绝不真实 git fetch / switch / push、绝不调真实 gh、
// 绝不触碰真实 ~/.pi/agent.worktrees。
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./faux-chat";
import {
	awaitSleepingRound,
	nextRound,
	openRouterHarness,
	type RouterOpened,
} from "./router-harness";
import { RouterDoc } from "../../durable-ext/router-doc";
import { dispatchWorktreeRoot } from "../../durable-ext/paths";
import { context } from "./pr-reconcile-testkit";
import type { RulingToolArgs } from "./ruling-fixtures";
import { awaitingMergeRecord, MERGED_AT, MERGE_COMMIT_OID, presetDispatch, prRecord, REPO_ROOT } from "./pr-reconcile-testkit";
import { setArchiveGh, setReconcileGit } from "../../durable-ext/router-pr-seams";
import type { GhRunner } from "../../durable-ext/router-pr-types";
import type { WorktreeGitRunner } from "../../durable-ext/worktree-types";

/** 归档 PR 的 URL 夹具。 */
export const ARCHIVE_URL = "https://github.com/catlain/agent-home/pull/99";

/** 外层仓 worktree 的检出路径（与生产同一 dispatchWorktreeRoot 派生——纯字符串无 IO，不碰真实目录）。 */
export const WT_PATH = dispatchWorktreeRoot("c");

/** 归档分支夹具（dispatchIdOf("c.md") = "c" → workbench/c-archive，design D9 分支约定）。 */
export const ARCHIVE_BRANCH = "workbench/c-archive";

/**
 * 假归档 gh 执行面（gh pr create / edit 经 setArchiveGh 注入）：calls 收 args 串；返回预设 PR URL
 * （缺省 ARCHIVE_URL）；error 设置则抛错（push / 提 PR 失败路径）。
 */
export function fakeArchiveGh(
	options: { readonly calls?: string[]; readonly url?: string; readonly error?: string } = {},
): GhRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (options.error !== undefined) throw new Error(options.error);
		return { stdout: `${options.url ?? ARCHIVE_URL}\n`, stderr: "" };
	};
}

/**
 * 归档 git 假面（fetch / symbolic-ref / rev-parse / switch / push 全记录）：扩展 pr-reconcile-testkit 的
 * fakeReconcileGit——symbolic-ref 返回 origin/main（默认分支解析，免真实 manifest 回退）、rev-parse --verify
 * 默认失败（分支不存在 → switch -c）、branchExists=true 时命中（→ switch 不带 -c）、rev-parse <oid>^{tree}
 * 返回树 OID；push 可注入失败（archiveDirect 被拒路径）。calls 收 `<args>@<cwd>`。
 */
export function fakeArchiveGit(
	options: {
		readonly calls?: string[];
		readonly branchExists?: boolean;
		readonly pushError?: string;
		readonly fetchError?: string;
	} = {},
) {
	return async (args: readonly string[], cwd: string) => {
		options.calls?.push(`${args.join(" ")}@${cwd}`);
		if (args[0] === "fetch" && options.fetchError !== undefined) throw new Error(options.fetchError);
		if (args[0] === "push" && options.pushError !== undefined) throw new Error(options.pushError);
		if (args[0] === "symbolic-ref") return { stdout: "origin/main\n", stderr: "" };
		if (args[0] === "rev-parse" && args[1] === "--verify") {
			if (options.branchExists !== true) throw new Error(`ref 不存在（注入）：${args[2]}`);
			return { stdout: "", stderr: "" };
		}
		if (args[0] === "rev-parse") return { stdout: `${"b".repeat(40)}\n`, stderr: "" };
		return { stdout: "", stderr: "" };
	};
}

/** 归档命令的 faux 路由（形态同 stage-gate-testkit.ts stageRoute 的命令段）：「【合并后归档」标记 →
 * 裁决应答（对象 = submit_ruling 工具调用 / 字符串 = 纯文本不提交）；toolResult 回确认。
 * observeCommand（批 I 任务 8.5 补缺）：命令段时点的观测回调（async 支持读 AgentDoc）——configure
 * （submit 前完成）之后、结算校回之前执行，观测 router 会话 agent cwd 的提交前中间态。 */
export function archiveRoute(
	ruling: RulingToolArgs | string,
	observeCommand?: () => Promise<void> | void,
): FauxResponseStep {
	return async (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("【合并后归档")) {
			await observeCommand?.();
			if (typeof ruling === "string") return fauxAssistantMessage(ruling);
			return fauxAssistantMessage([fauxToolCall("submit_ruling", ruling as never)], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage("收到。");
	};
}

// ─── 领域夹具与「预置 → 推进一轮」helper（用例单源）──────────────────────────────────

/** 全 merged work PR 的 awaiting_merge 分派夹具基座。 */
export function mergedChangeRecord() {
	return awaitingMergeRecord([{ ...prRecord(), state: "merged", mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID }]) as Record<string, unknown> & { status: "awaiting_merge" };
}

export type ArchiveRoundOptions = {
	/** 覆盖预置分派字段（route / changeName / worktrees / prs 等）。 */
	readonly overrides?: Record<string, unknown>;
	/** doc 顶层 archiveDirect（④⑤ 直推用例传 true）。 */
	readonly archiveDirect?: boolean;
	/** 归档命令的裁决应答（对象 = submit_ruling 调用 / 字符串 = 纯文本）。 */
	readonly ruling: RulingToolArgs | string;
	/** 定制 git / gh 假面（缺省记录面）。 */
	readonly git?: WorktreeGitRunner;
	readonly gh?: GhRunner;
	/** git / gh 调用记录（用例传入收集）。 */
	readonly gitCalls?: string[];
	readonly ghCalls?: string[];
	/** 归档命令时点的观测回调（批 I 任务 8.5 补缺；runArchiveRound 绑定 opened 后传给 archiveRoute）。 */
	readonly observeCommand?: (opened: RouterOpened) => Promise<void> | void;
};

/**
 * 「第一轮入睡 → 注入假面与归档路由 → 预置全 merged change 分派（+ archiveDirect）→ 推进一轮 →
 * 第二轮入睡」的用例单源：返回 opened，断言直接用（记录面用例传入 calls 数组收集）。
 */
export async function runArchiveRound(
	options: ArchiveRoundOptions,
): Promise<{ opened: RouterOpened }> {
	const opened = await openRouterHarness();
	await awaitSleepingRound(opened.harness, opened.taskId, 2);
	setReconcileGit(options.git ?? fakeArchiveGit({ calls: options.gitCalls }));
	setArchiveGh(options.gh ?? fakeArchiveGh({ calls: options.ghCalls }));
	const observe = options.observeCommand;
	opened.faux.setResponses(
		Array.from({ length: 60 }, () => archiveRoute(options.ruling, observe === undefined ? undefined : () => observe(opened))),
	);
	if (options.archiveDirect === true) {
		await opened.harness.commit(async (tx) => {
			(await tx.doc(RouterDoc)).archiveDirect = true;
		}, context);
	}
	await presetDispatch(opened, {
		...mergedChangeRecord(),
		route: "change",
		changeName: "y",
		worktrees: [{ repoRoot: REPO_ROOT, path: WT_PATH, branch: "workbench/c-agent" }],
		...options.overrides,
	} as never);
	await nextRound(opened.harness, opened.taskId);
	await awaitSleepingRound(opened.harness, opened.taskId, 3);
	return { opened };
}
