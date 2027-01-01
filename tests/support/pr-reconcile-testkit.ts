// PR 对账接缝的测试夹具（change durable-router-pr-gate 批 E；形态同 publish-testkit.ts / worktree-testkit.ts
// ——shepherd 200 行阈值单列文件）。
// 隔离纪律（任务书硬约束）：夹具假实现记录入参，绝不真实 gh pr view / git fetch / 写真实守卫台账 / 触碰真实 ~/.pi/agent.worktrees（openRouterHarness 默认注入）。
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { PrRecord } from "../../durable-ext/dispatch-record";
import { RouterDoc, type DispatchRecord } from "../../durable-ext/router-doc";
import { handlePrCheckRequest } from "../../durable-ext/router-pr-http";
import {
	setArchiveGh,
	setLedgerRegistrar,
	setPrViewGh,
	setPrWorktreeRemover,
	setReconcileGit,
	type DispatchWorktreeRemover,
	type LedgerRegistrar,
} from "../../durable-ext/router-pr-seams";
import type { GhRunner } from "../../durable-ext/router-pr-types";
import type { WorktreeGitRunner } from "../../durable-ext/worktree-types";
import type { RouterOpened } from "./router-harness";
import { awaitSleepingRound, nextRound } from "./router-rotation";

export const context: Context = BACKGROUND_CONTEXT;

/** 一次台账登记调用的入参记录（断言「入参 = mergeCommit 树 OID」与登记仓根）。 */
export type LedgerCall = { readonly treeOid: string; readonly repoRoot: string };

/**
 * 假 gh pr view 执行面：按 options.state 返回 gh --json 输出（缺省 OPEN——对账无害态，既有链路零影响）；
 * MERGED 附 mergedAt + mergeCommit.oid；error 设置则抛错（gh 报错留痕路径）。calls 收查询的 PR url。
 * mergeable（change router-pr-conflict-reconcile 任务 4.1）：传入才写该字段，缺省不写 → 既有用例不变。
 */
export function fakePrViewGh(
	options: {
		readonly calls?: string[];
		readonly state?: "OPEN" | "MERGED" | "CLOSED";
		readonly mergedAt?: string;
		readonly mergeCommitOid?: string;
		readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
		readonly error?: string;
	} = {},
): GhRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (options.error !== undefined) throw new Error(options.error);
		const state = options.state ?? "OPEN";
		const payload = {
			state,
			...(state === "MERGED"
				? {
						mergedAt: options.mergedAt ?? "2026-12-31T10:00:00Z",
						mergeCommit: { oid: options.mergeCommitOid ?? "a".repeat(40) },
					}
				: {}),
			...(options.mergeable !== undefined ? { mergeable: options.mergeable } : {}),
		};
		return { stdout: JSON.stringify(payload), stderr: "" };
	};
}

/**
 * 假 git 执行面（对账的 fetch / rev-parse）：calls 收 args 串；rev-parse 返回预设树 OID（缺省 40 个 b）；
 * error 设置则抛错（fetch / rev-parse 失败路径）。
 */
export function fakeReconcileGit(
	options: { readonly calls?: string[]; readonly treeOid?: string; readonly error?: string } = {},
): WorktreeGitRunner {
	return async (args) => {
		options.calls?.push(args.join(" "));
		if (options.error !== undefined) throw new Error(options.error);
		if (args[0] === "rev-parse") return { stdout: `${options.treeOid ?? "b".repeat(40)}\n`, stderr: "" };
		return { stdout: "", stderr: "" };
	};
}

/** 假台账登记面：calls 收 { treeOid, repoRoot }；ok=false 模拟登记失败（下一轮重试用例）。 */
export function fakeLedgerRegistrar(
	options: { readonly calls?: LedgerCall[]; readonly ok?: boolean; readonly text?: string } = {},
): LedgerRegistrar {
	return async (treeOid, repoRoot) => {
		options.calls?.push({ treeOid, repoRoot });
		return { ok: options.ok !== false, text: options.text ?? `[ledger] 树 OID 新登记：${treeOid}` };
	};
}

/** 假清理面（4.2 补清重试）：calls 收 `<dispatchId>:<worktrees 数>`。 */
export function fakePrWorktreeRemover(
	options: { readonly calls?: string[]; readonly ok?: boolean; readonly text?: string } = {},
): DispatchWorktreeRemover {
	return async (dispatchId, worktrees) => {
		options.calls?.push(`${dispatchId}:${worktrees.length}`);
		return { ok: options.ok !== false, text: options.text ?? `fake cleanup ${dispatchId}` };
	};
}

// ─── 领域夹具（对账用例的单源 helper；两测试文件共用）─────────────────────────────────

export const PR_URL = "https://github.com/catlain/agent-home/pull/11";
/** 第二张 open PR（任务 4.4 冲突集合变化用例：另一张 PR 新变 CONFLICTING）。 */
export const PR_URL_2 = "https://github.com/catlain/agent-home/pull/12";
export const REPO_ROOT = "/fake/main-repo";
export const TREE_OID = "b".repeat(40);
export const MERGE_COMMIT_OID = "c".repeat(40);
export const MERGED_AT = "2026-12-31T10:00:00Z";

/** 第二张 open PR 夹具记录（同仓另一张 PR；仅 url / number 不同）。 */
export function prRecord2(overrides: Partial<PrRecord> = {}): PrRecord {
	return prRecord({ number: 12, url: PR_URL_2, ...overrides });
}

/** open PR 夹具记录（phase work、外层仓形态；对账面只消费 url / repoRoot / state）。 */
export function prRecord(overrides: Partial<PrRecord> = {}): PrRecord {
	return {
		repo: "agent",
		repoRoot: REPO_ROOT,
		branch: "workbench/20261231-000000-aa-agent",
		phase: "work",
		number: 11,
		url: PR_URL,
		state: "open",
		...overrides,
	};
}

/** awaiting_merge 分派夹具（owner / anchor 由 presetDispatch 占位——对账面只看 status 与 prs）。 */
export function awaitingMergeRecord(prs: PrRecord[]): Partial<DispatchRecord> & Pick<DispatchRecord, "status"> {
	return { status: "awaiting_merge", reportSeq: 1, prs };
}

/** 预置一条分派记录（status 必填；owner / anchor / round 缺省借 router 自身 id 与 1 占位）。 */
export async function presetDispatch(
	opened: RouterOpened,
	record: Partial<DispatchRecord> & Pick<DispatchRecord, "status">,
): Promise<void> {
	await opened.harness.commit(async (tx) => {
		const d = await tx.doc(RouterDoc);
		d.dispatches["c.md"] = {
			...record,
			ownerConversationId: record.ownerConversationId ?? opened.conversationId,
			anchorTaskId: record.anchorTaskId ?? opened.taskId,
			round: record.round ?? 1,
		};
	}, context);
}

/** 第一轮入睡 → 预置 → 推进一轮（gate 对账）→ 第二轮入睡的稳定态（signals 断言用）。 */
export async function openRoundWithPreset(
	opened: RouterOpened,
	record: Partial<DispatchRecord> & Pick<DispatchRecord, "status">,
): Promise<{ signals: readonly { signal: string; key: string }[] }> {
	await presetDispatch(opened, record);
	await nextRound(opened.harness, opened.taskId);
	const sleeping = await awaitSleepingRound(opened.harness, opened.taskId, 3);
	return { signals: sleeping.signals };
}

/**
 * openRouterHarness 的默认注入（OPEN 无害态 + 记录面）：跑 gate 相位的既有 / 新用例不经真实 gh / git /
 * 台账 / 清理。返回各假面；定制返回的用例 open 后用 set* 覆盖注入。
 */
export function installDefaultPrReconcileFakes() {
	const gh = fakePrViewGh();
	const git = fakeReconcileGit();
	const ledger = fakeLedgerRegistrar();
	const remover = fakePrWorktreeRemover();
	// 归档 gh 缺省假面（返回固定 URL 的无害面——归档用例经 archive-gate-testkit 的 fakeArchiveGh 覆盖注入；
	// 不 import 之：archive-gate-testkit 反向 import 本文件，会循环）
	const archiveGh: GhRunner = async () => ({ stdout: "https://github.com/catlain/agent-home/pull/99\n", stderr: "" });
	setPrViewGh(gh);
	setReconcileGit(git);
	setLedgerRegistrar(ledger);
	setPrWorktreeRemover(remover);
	setArchiveGh(archiveGh);
	return { gh, git, ledger, remover, archiveGh };
}

/** 恢复生产面（测试文件 afterEach 用；生产代码路径回到真实实现）。 */
export function restorePrReconcileFakes(): void {
	setPrViewGh(undefined);
	setReconcileGit(undefined);
	setLedgerRegistrar(undefined);
	setPrWorktreeRemover(undefined);
	setArchiveGh(undefined);
}

/** 临时端口 HTTP server，直跑 handlePrCheckRequest（形态同 question-harness 的 startQuestionServer；listen(0)）。 */
export async function startPrCheckServer(harness: Harness): Promise<{ base: string; close: () => Promise<void> }> {
	const server = createServer((req, res) => {
		void handlePrCheckRequest(req, res, { harness, context });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${port}`,
		close: async () => void (await new Promise<void>((resolve) => server.close(() => resolve()))),
	};
}
