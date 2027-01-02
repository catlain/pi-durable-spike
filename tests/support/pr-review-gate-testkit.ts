// PR 审查流程测试夹具（change durable-pr-review-gate 任务 4.2；形态同 archive-gate-testkit——每链路
// 一文件，shepherd 阈值单列）。函数级单元驱动：fake LoopRuntime 包装真 harness（snapshot / commit 转发、
// report 收集），fake ConversationHandle 模拟 router 行为（记录提交 → 按 faux 裁决参数写 findings 文件与
// doc.ruling → wait 返回有 answer）——不经真实会话 run，不经 router 循环（接线归批 D2）。
// 隔离纪律：门禁 / 合并 / diff / view 全走 pr-review-testkit + pr-reconcile-testkit 假面；报告目录经
// setReportsDir 注入临时目录（绝不写真实 ~/.pi/durable/）；绝不真实 gh / git / npm。
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { LoopRuntime } from "../../durable-ext/router-dispatch";
import { RouterDoc } from "../../durable-ext/router-doc";
import { dispatchWorktreeRoot } from "../../durable-ext/paths";
import { setReportsDir } from "../../durable-ext/router-pr-review-report";
import { setPrViewGh, setReviewGh } from "../../durable-ext/router-pr-seams";
import type { GhRunner } from "../../durable-ext/router-pr-types";
import {
	awaitSleepingRound,
	type RouterOpened,
} from "./router-harness";
import { context } from "./pr-reconcile-testkit";
import { awaitingMergeRecord, presetDispatch, prRecord, REPO_ROOT } from "./pr-reconcile-testkit";
import { installDefaultPrReviewFakes, restorePrReviewFakes } from "./pr-review-testkit";
import type { RulingToolArgs } from "./ruling-fixtures";
import { nowClock } from "./router-rotation";

/** 审查用外层仓 open PR 的 URL / head OID（mergePrSquash 的 --match-head-commit 锁值）。 */
export const REVIEW_URL = "https://github.com/catlain/agent-home/pull/33";
export const REVIEW_HEAD_OID = "a".repeat(40);
export const REVIEW_NUMBER = 33;
/** 审查测试条目（presetDispatch 固定 c.md）与检出路径（dispatchIdOf("c.md") = "c"）。 */
export const REVIEW_FILE = "c.md";
export const REVIEW_WT_PATH = dispatchWorktreeRoot("c");

/** 审查报告 / findings 的隔离临时目录（mkdtemp；close 时 rm）。 */
export function openReportsIsolation(): { dir: string; restore: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "pr-review-gate-test-"));
	setReportsDir(dir);
	return { dir, restore: () => { setReportsDir(undefined); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}

/** view 假面（gh pr view --json number,files,headRefOid）：审查准备事实——files 与真 gh 同形（[{path}] 对象数组），走纯文档分支（非保护路径）。 */
export function fakeReviewViewGh(options: { readonly files?: readonly string[] } = {}): GhRunner {
	return async (args) => {
		if (args.includes("number,files,headRefOid")) {
			const files = (options.files ?? ["git/github.com/catlain/docs/agent/x.md"]).map((path) => ({ path }));
			return {
				stdout: JSON.stringify({
					number: REVIEW_NUMBER,
					headRefOid: REVIEW_HEAD_OID,
					files,
				}),
				stderr: "",
			};
		}
		return { stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
	};
}

/** diff 假面（gh pr diff）：固定文本；calls 收集（断言每待审 PR 一次）。 */
export function fakeReviewDiffGh(calls: string[]): GhRunner {
	return async (args) => {
		calls.push(args.join(" "));
		return { stdout: `diff --git a/x.md b/x.md（${args[2]}）\n`, stderr: "" };
	};
}

/** approve 合并假面：pr view headRefOid → 锁 OID JSON；pr merge → ok（抛错注入 mergeError）；calls 收全部调用。 */
export function fakeApproveMergeGh(options: { readonly mergeError?: string; readonly calls?: string[] } = {}): GhRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (args[1] === "view") return { stdout: JSON.stringify({ headRefOid: REVIEW_HEAD_OID }), stderr: "" };
		if (options.mergeError !== undefined) throw new Error(options.mergeError);
		return { stdout: "merged\n", stderr: "" };
	};
}

/** 预置 awaiting_merge 分派（外层仓 open PR + 检出记录 + reportSeq 1 + change route）。 */
export async function presetReviewDispatch(
	opened: RouterOpened,
	overrides: Record<string, unknown> = {},
): Promise<void> {
	await presetDispatch(opened, {
		...awaitingMergeRecord([{ ...prRecord(), url: REVIEW_URL, number: REVIEW_NUMBER }]),
		route: "change",
		changeName: "y",
		worktrees: [{ repoRoot: REPO_ROOT, path: REVIEW_WT_PATH, branch: "workbench/c-agent" }],
		...overrides,
	} as never);
}

/** 打开 harness + 预置 awaiting_merge 分派 + 注入审查假面（view / diff 覆盖；gate / merge 缺省面），等首轮入睡。 */
export async function openReviewFixture(options: { readonly viewFiles?: readonly string[] } = {}): Promise<{
	opened: RouterOpened;
isolation: { dir: string; restore: () => void };
	/** diff 假面的调用记录（断言每待审 PR 一次）。 */
	diffCalls: string[];
}> {
	const { openRouterHarness } = await import("./router-harness");
	const opened = await openRouterHarness();
	await awaitSleepingRound(opened.harness, opened.taskId, 2);
	installDefaultPrReviewFakes();
	setPrViewGh(fakeReviewViewGh({ files: options.viewFiles }));
	const diffCalls: string[] = [];
	setReviewGh(fakeReviewDiffGh(diffCalls));
	const isolation = openReportsIsolation();
	await presetReviewDispatch(opened);
	return { opened, isolation, diffCalls };
}

/** fake review runtime（返回值里的 submissions / reports 供断言；handleOptions 控制 router 应答形态）。 */
export type FakeReviewRuntime = {
	readonly runtime: LoopRuntime;
	readonly submissions: readonly { readonly requestId: string; readonly content: string }[];
	readonly reports: Error[];
};

export type FakeHandleOptions = {
	/** 裁决参数（写 doc.ruling；缺省 approve 无 Critical）；undefined = 纯文本应答（不写 ruling）。 */
	readonly ruling?: RulingToolArgs;
	/** 写入 findings 文件的内容（对象 → JSON.stringify；undefined = 不写文件）。 */
	readonly findings?: object | string;
	/** conversation 返回 undefined（会话未接线用例）。 */
	readonly noHandle?: boolean;
};

/** findings 路径从命令文本提取（非贪婪到 findings.json 止——Windows 路径可能含空格）。 */
function findingsPathOf(content: string): string | undefined {
	const match = /写入文件 (.+?findings\.json)/.exec(content);
	return match?.[1];
}

/** fake LoopRuntime + fake ConversationHandle（文件头形态）。 */
export function makeReviewRuntime(opened: RouterOpened, options: FakeHandleOptions = {}): FakeReviewRuntime {
	const submissions: { requestId: string; content: string }[] = [];
	const reports: Error[] = [];
	const harness = opened.harness;
	const handle = options.noHandle === true
		? undefined
		: {
				submit: async (input: { content: string; requestId: string }) => {
					submissions.push({ requestId: input.requestId, content: input.content });
					const doc = await harness.snapshot(RouterDoc, context);
					const path = findingsPathOf(input.content);
					if (path !== undefined && options.findings !== undefined) {
						writeFileSync(path, typeof options.findings === "string" ? options.findings : JSON.stringify(options.findings), "utf-8");
					}
					if (options.ruling !== undefined) {
						await harness.commit(async (tx) => {
							const current = (await tx.doc(RouterDoc)).dispatches[REVIEW_FILE];
							if (current === undefined) return undefined;
							current.ruling = { ...options.ruling, seq: current.reportSeq ?? 1, round: doc?.round ?? 0, submittedAt: nowClock() } as never;
							return undefined;
						}, context);
					}
					return { wait: async () => ({ answer: { id: 1 } }) };
				},
			};
	const runtime = {
		snapshot: (doc: typeof RouterDoc, ctx: Context) => harness.snapshot(doc, ctx),
		commit: (fn: Parameters<typeof harness.commit>[0], ctx: Context) => harness.commit(fn, ctx),
		conversation: async () => handle,
		report: (error: Error) => reports.push(error),
		now: () => nowClock(),
	} as unknown as LoopRuntime;
	return { runtime, submissions, reports };
}

/** findings 是否已由 router 写出（极端态用例断言）。 */
export function findingsFileWritten(content: string): boolean {
	const path = findingsPathOf(content);
	return path !== undefined && existsSync(path);
}

/** 关闭 harness + 恢复全部假面 + 清隔离目录（用例收尾单源）。 */
export async function closeReviewFixture(
	opened: RouterOpened,
	isolation: { dir: string; restore: () => void },
): Promise<void> {
	await opened.harness.close(context);
	restorePrReviewFakes();
	setPrViewGh(undefined);
	setReviewGh(undefined);
	isolation.restore();
}
