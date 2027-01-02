// PR 合并 / 关闭处置的纯执行面（change durable-pr-review-gate 任务 3.3，design D9；独立文件——
// 接缝定义在 router-pr-seams.ts、门禁判定在 router-pr-gate.ts、对账在 router-pr-reconcile.ts，
// 每链路一文件先例；流程判定（门禁红不进合并 / approve 才合 / 失败后重审节奏）归任务 4.2 审查
// 流程模块——本模块只收裁决结果 → 跑命令 → 返回结果，调用方传具体字段，不做记录检索）。
// 安全隔离（任务书硬约束）：gh / git 一律经合并执行接缝（mergeGhRun / mergeGitRun，生产 defaultGh /
// defaultGit），测试注入假实现记录入参——禁止真实执行 gh / git。
// 先例纪律（design D9 / ADR-0144）：squash 合并 + `--match-head-commit` head OID 锁 + 合并命令
// SHALL NOT 带 `--delete-branch`（worktree 检出仍持分支引用，本地分支由收口清理面删）；删远端分支
// 走 git 面 `push origin --delete <branch>`，跑在该 PR 对应 WorktreeRecord.path。
// 永不抛（router-pr-gate.ts 先例）：执行 / 解析异常一律兜底 catch 归失败 + describeError 全文留痕，
// 消费者免 try/catch；超时缺省 gh = GH_TIMEOUT_MS、git = WORKTREE_TIMEOUT_MS（design D9 取值），
// 入参 timeoutMs 可覆盖。
import { GH_TIMEOUT_MS } from "./router-pr-types.ts";
import { mergeGhRun, mergeGitRun } from "./router-pr-seams.ts";
import { describeError, WORKTREE_TIMEOUT_MS } from "./worktree-git.ts";

/** 单次处置的结果（ok = 命令执行成功；text = 成功输出摘要 / 失败全文留痕）。 */
export type PrDisposeResult = {
	readonly ok: boolean;
	/** 合并时重取并锁定的 head OID（--match-head-commit 的取值；其余操作 undefined）。 */
	readonly headOid?: string;
	readonly text: string;
};

/** gh 处置输入（url / repoRoot 由调用方从 PrRecord 取；超时缺省 GH_TIMEOUT_MS）。 */
export type PrDisposeGhInput = {
	/** PR URL（gh pr <子命令> 的目标）。 */
	readonly url: string;
	/** gh 运行目录（仓根；对账 viewPr 同面先例 pr.repoRoot）。 */
	readonly repoRoot: string;
	readonly timeoutMs?: number;
};

/**
 * squash 合并（design D9 ③ 处置段 approve 分支）：
 * 1. `gh pr view <url> --json headRefOid` 重取当前 head OID（先例形态 router-pr-reconcile.ts:65）；
 * 2. 重取 OID ≠ 调用方传入的期望 OID → 拒绝合并不执行 merge（防对账 / 审查后 head 前进——
 *    保证合并内容就是审查过的 diff；调用方按「合并执行失败」口径留痕下轮重审，design D8）；
 * 3. `gh pr merge <url> --squash --match-head-commit <oid>`（SHALL NOT 带 --delete-branch）。
 */
export async function mergePrSquash(
	input: PrDisposeGhInput & { readonly expectedHeadOid: string },
): Promise<PrDisposeResult> {
	const timeoutMs = input.timeoutMs ?? GH_TIMEOUT_MS;
	try {
		const view = await mergeGhRun(["pr", "view", input.url, "--json", "headRefOid"], input.repoRoot, timeoutMs);
		const payload = JSON.parse(view.stdout) as { headRefOid?: string };
		if (typeof payload.headRefOid !== "string") {
			return { ok: false, text: `gh pr view --json headRefOid 未返回 headRefOid：${view.stdout}` };
		}
		if (payload.headRefOid !== input.expectedHeadOid) {
			return {
				ok: false,
				headOid: payload.headRefOid,
				text: `head OID 不匹配：期望 ${input.expectedHeadOid}，当前 ${payload.headRefOid}（对账后 head 前进，不合并）`,
			};
		}
		const merged = await mergeGhRun(
			["pr", "merge", input.url, "--squash", "--match-head-commit", payload.headRefOid],
			input.repoRoot,
			timeoutMs,
		);
		return { ok: true, headOid: payload.headRefOid, text: merged.stdout || "merged" };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}

/** 关闭 PR 并附评论（reject / 门禁红拒绝处置：`gh pr close <url> --comment <text>`，design D9）。 */
export async function closePr(
	input: PrDisposeGhInput & { readonly comment: string },
): Promise<PrDisposeResult> {
	const timeoutMs = input.timeoutMs ?? GH_TIMEOUT_MS;
	try {
		const closed = await mergeGhRun(
			["pr", "close", input.url, "--comment", input.comment],
			input.repoRoot,
			timeoutMs,
		);
		return { ok: true, text: closed.stdout || "closed" };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}

/** PR 评论留痕（Warning 原文留痕：`gh pr comment <url> --body <text>`，design D2 第 5 条 / D9）。 */
export async function commentPr(
	input: PrDisposeGhInput & { readonly body: string },
): Promise<PrDisposeResult> {
	const timeoutMs = input.timeoutMs ?? GH_TIMEOUT_MS;
	try {
		const commented = await mergeGhRun(
			["pr", "comment", input.url, "--body", input.body],
			input.repoRoot,
			timeoutMs,
		);
		return { ok: true, text: commented.stdout || "commented" };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}

/** 删远端分支（合并后处置：`git push origin --delete <branch>`，跑在该 PR 对应检出 path；超时缺省 WORKTREE_TIMEOUT_MS）。 */
export async function deleteRemoteBranch(input: {
	/** 工作分支（PrRecord.branch，workbench/* 前缀）。 */
	readonly branch: string;
	/** git 运行目录（该 PR 对应的 WorktreeRecord.path）。 */
	readonly wtPath: string;
	readonly timeoutMs?: number;
}): Promise<PrDisposeResult> {
	const timeoutMs = input.timeoutMs ?? WORKTREE_TIMEOUT_MS;
	try {
		const pushed = await mergeGitRun(["push", "origin", "--delete", input.branch], input.wtPath, timeoutMs);
		return { ok: true, text: pushed.stdout || pushed.stderr || "deleted" };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}
