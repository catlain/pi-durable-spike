// 组合入口：执行提交计划 → 逐仓 push + 提 PR → 互引回填 → 产出可写 DispatchRecord.prs[] 的记录
// （change durable-router-pr-gate 任务 3.1 + 3.2 的调用方串接，design D5 / D6；面向批 D 接线——
// router-done-gate（done approve）与 router-stage-gate（stage_done(apply) verify approve）调用本入口）。
// 纪律（Design Note §7「commit 回调内禁 IO」口径）：所有 IO（git add / commit / push、gh pr create / edit）
// 在本函数内执行完毕，只返回结构化结果（提交留痕 text + 可直接写 prs[] 的记录）——调用方拿结果后在同一
// commit 写回 doc 并置 awaiting_merge，本模块不碰 durable API。
// 逐仓口径：任一仓失败即中止（提交失败 reroute 口径）、已成功仓如实随结果返回不回滚；失败全文留痕投回
// router 会话重新出计划。重试幂等：提交层 = 已全在 HEAD 跳过 add / commit（router-commit-repo.ts）；
// PR 层 = existingPrs 同仓同分支 open 复用 URL 跳过 create + create 报 already exists 解析复用（router-pr.ts）。
// 安全隔离（任务书硬约束）：git push 只对临时 bare 远端（测试注入）；gh 一律假实现（测试注入）——禁止真实
// push 与真实 gh；本模块缺省面只在生产路径使用。
import type { PrRecord, WorktreeRecord } from "./dispatch-record.ts";
import { dispatchIdOf } from "./dispatch-worktree.ts";
import { executeCommitPlan } from "./router-commit.ts";
import type { CommitPlanInput } from "./router-commit.ts";
import { pushAndCreatePrs } from "./router-pr.ts";
import type { PrBodyContext, PrOutcome, PrTarget, PushAndCreatePrsOptions } from "./router-pr-types.ts";
import { repoSlug } from "./paths.ts";
import { samePath } from "./worktree-git.ts";

/** executeCommitAndPrs 的入参（plan 与 PR 正文语境、检出记录、已落盘 PR——前次重试的幂等锚点）。 */
export type CommitAndPrsInput = {
	/** 提交计划（files 绝对路径 + message；合法性由 executeCommitPlan 校验）。 */
	readonly plan: CommitPlanInput;
	/** PR 正文语境（条目名 / route / change 名 / 提交说明全文——标题取首行）。 */
	readonly body: PrBodyContext;
	/** 检出记录（SKIP_TESTS 注入 + PrRecord.repoRoot / slug 来源；主检出仓无记录 → repoRoot = toplevel）。 */
	readonly worktrees?: readonly WorktreeRecord[];
	/** 已落盘的 open PR（重试幂等：同仓同分支 open → 跳过 create 复用 URL，只补互引回填）。 */
	readonly existingPrs?: readonly PrRecord[];
};

export type CommitAndPrsOptions = PushAndCreatePrsOptions & {
	/** 允许根（缺省 = 主仓 + worktree 总根；测试注入临时目录）。 */
	readonly allowRoot?: string | readonly string[];
	/** 提交阶段 git 命令超时（缺省 COMMIT_TIMEOUT_MS；push 用 gitTimeoutMs）。 */
	readonly timeoutMs?: number;
	/** worktree 总根（workbench/ 前缀断言作用域；缺省 WORKTREE_ROOT）。 */
	readonly worktreeRoot?: string;
};

/** 组合结果：ok = 提交与 PR 全链路成功（prs 可写回、调用方置 awaiting_merge）；失败时 text 含全文留痕。 */
export type CommitAndPrsResult = {
	readonly ok: boolean;
	readonly text: string;
	/** 可直接写 DispatchRecord.prs[] 的记录（只含已成功仓；phase 恒 "work"）。 */
	readonly prs: PrOutcome[];
};

/**
 * 面向调用方的组合入口（批 D 接线）：executeCommitPlan → 逐仓映射 PrTarget → pushAndCreatePrs。
 * 返回结构化结果，不写 doc、不置状态——那是调用方在同一 commit 里的事。
 */
export async function executeCommitAndPrs(
	input: CommitAndPrsInput,
	options: CommitAndPrsOptions = {},
): Promise<CommitAndPrsResult> {
	const execution = await executeCommitPlan(input.plan, {
		allowRoot: options.allowRoot,
		timeoutMs: options.timeoutMs,
		worktreeRoot: options.worktreeRoot,
		worktrees: input.worktrees,
	});
	if (!execution.ok || execution.repos === undefined) {
		return { ok: false, text: execution.text, prs: [] };
	}
	// 提交结果 → PR 目标：检出记录按 toplevel 匹配（PrRecord.repoRoot = 主检出侧仓根）；slug 取仓短名约定
	// 单源 repoSlug（批 K 任务 10.2 ① / 10.3 ①，design D2：外层仓 = agent / 岛仓 = 岛名；dispatchId 从条目名
	// 派生，与建检出同口径）——第二参传检出路径 repo.repoRoot（execution.repos[] 的 toplevel，与 wtPath 同值）：
	// repoSlug 第一分支比较 dispatchWorktreeRoot(dispatchId)，只有检出路径命中外层仓分支（传主检出侧仓根
	// 则永不命中、slug 退化为目录名）；主检出仓无记录 → repoRoot = toplevel 自身）；push 与 gh 在 toplevel 执行
	const targets: PrTarget[] = execution.repos.map((repo) => {
		const record = input.worktrees?.find((entry) => samePath(entry.path, repo.repoRoot));
		const repoRoot = record?.repoRoot ?? repo.repoRoot;
		return { wtPath: repo.repoRoot, repoRoot, branch: repo.branch, slug: repoSlug(dispatchIdOf(input.body.entryName), repo.repoRoot) };
	});
	const prResult = await pushAndCreatePrs(targets, input.body, options, input.existingPrs);
	return {
		ok: prResult.ok,
		text: `提交留痕：\n${execution.text}\nPR 留痕：\n${prResult.text}`,
		prs: prResult.prs,
	};
}
