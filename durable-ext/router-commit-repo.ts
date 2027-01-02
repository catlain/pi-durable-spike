// 单仓提交执行细节（change durable-router-pr-gate 任务 3.1，design D5；从 router-commit.ts 拆出——
// shepherd 200 行阈值，先例 worktree-git.ts / stage-command-input.ts）。
// 口径（tasks 3.1 原文）：
// - toplevel 落在 worktree 总根之下 → 断言当前分支带 workbench/ 前缀（防误在默认分支提交；不带即 throw，
//   由调用方按「仓提交失败」fail-loud 处置）；
// - 幂等重试（审查 M2）：`git status --porcelain -- <pathspec>` 空 且 pathspec 全在分支 HEAD
//   （`git cat-file -e HEAD:<path>`）→ 跳过 add / commit（action: "already-committed"），调用方直接进
//   push 与提 PR（防 nothing-to-commit 死循环）；
// - worktree 提交一律注入 SKIP_TESTS=1（tasks 11.2，真机首跑修订：有检出记录 record 即注入，主检出仓无
//   记录不注入——联接成功但岛仓 coverage 不达阈值时 ④ 段同样必拦，不注入则 commit-failed 每 30 分钟死
//   循环；只豁免守卫钩子 ④ vitest 段，守卫 ①②③ 与台账登记不受影响）并在提交说明追加留痕行；
// - pathspec 一律 posix 斜杠（status / cat-file 的 rev:path 口径，Windows 反斜杠路径先归一）；
// - 主检出仓不是合法提交面（change fix-router-commit-main-checkout-mapping design D2）：repoRoot 等于主仓根
//   （mainRepoRoot，缺省 MAIN_REPO_ROOT）或落在其下（岛仓主检出根）→ throw，与 workbench/ 前缀断言并列；
// - 失败 throw（execFile 错误对象或断言 Error），由调用方 catch 后 describeError 全文留痕处置。
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { WorktreeRecord } from "./dispatch-record.ts";
import { MAIN_REPO_ROOT } from "./paths.ts";
import { defaultGit, gitOk, samePath } from "./worktree-git.ts";
import type { WorktreeGitRunner } from "./worktree-types.ts";

/** 提交说明追加的留痕行（tasks 11.2，口径同 apply-log：④ 段豁免 / coverage 债条目号 / 测试门承接）。 */
const SKIP_TESTS_NOTE =
	"④ 段（vitest）经 SKIP_TESTS=1 豁免（coverage 债 20261231-234410-e2：58% < 90%）；守卫 ①②③ 与台账登记不豁免；测试门由 /opsx-verify 99.3 承接";

/** 单仓提交结果（router-commit.ts 聚合进 CommitExecution.repos；组合入口据此 push + 提 PR）。 */export type RepoCommitOutcome = {
	/** 提交实际所在的 toplevel（主检出仓根或 worktree 检出根；PrRecord.repoRoot 用它）。 */
	readonly repoRoot: string;
	/** 该仓当前分支（workbench/<dispatch-id>-<slug>；主检出仓 = 其检出分支）。 */
	readonly branch: string;
	/** committed = 本次真实提交；already-committed = 幂等跳过（产物全在 HEAD，直接进 push 与提 PR）。 */
	readonly action: "committed" | "already-committed";
	/** git commit 输出首行（action = committed 时有；留痕摘要）。 */
	readonly summary?: string;
	/** 留痕（SKIP_TESTS 注入说明等；无则不写，strict JSON 安全）。 */
	readonly note?: string;
};

export type CommitRepoGroupInput = {
	/** 该仓 toplevel（主检出仓根或 worktree 检出根）。 */
	readonly repoRoot: string;
	/** 相对仓根的 pathspec（posix 斜杠；调用方分组时归一）。 */
	readonly pathspecs: readonly string[];
	/** commit message 临时文件（调用方统一写好，-F 传入）。 */
	readonly msgFile: string;
	readonly timeoutMs: number;
	/** worktree 总根（toplevel 在其下 → workbench/ 前缀断言生效；调用方传 WORKTREE_ROOT 或注入值）。 */
	readonly worktreeRoot: string;
	/** 主仓根（repoRoot 等于它或落在其下 → 主检出断言 throw；缺省 MAIN_REPO_ROOT，测试注入临时目录）。 */
	readonly mainRepoRoot?: string;
	/** 该仓对应的检出记录（按 toplevel = record.path 匹配；有记录 → 一律注入 SKIP_TESTS，主检出仓无记录不注入）。 */
	readonly record?: WorktreeRecord;
	/** git 执行面（缺省 defaultGit；测试注入 spy 断言 add / commit 调用与 env 透传）。 */
	readonly runGit?: WorktreeGitRunner;
};

/**
 * 对一个仓执行该组的提交（add + commit -F；断言 / 幂等 / SKIP_TESTS 注入口径见文件头）。
 * 失败 throw（execFile 错误对象或断言 Error）——调用方 catch 后按「仓提交失败」全文留痕处置。
 */
export async function commitRepoGroup(input: CommitRepoGroupInput): Promise<RepoCommitOutcome> {
	const runGit = input.runGit ?? defaultGit;
	const mainRepoRoot = input.mainRepoRoot ?? MAIN_REPO_ROOT;
	// 分支查询失败容忍（unborn branch：git init 后无首提交的仓，临时测试仓形态）——断言不适用、分支留空；
	// worktree 检出必有 HEAD（建检出时已带分支），不受此影响
	let branch = "";
	try {
		branch = (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], input.repoRoot, input.timeoutMs)).stdout.trim();
	} catch {
		branch = "";
	}
	// 主检出断言（design D2）：等值 + 其下（覆盖岛仓主检出根），不依赖 branch 是否取到
	if (samePath(input.repoRoot, mainRepoRoot) || underSubtree(input.repoRoot, mainRepoRoot)) {
		throw new Error(
			`仓 ${input.repoRoot} 是主检出仓——主检出不是合法提交面，拒绝提交（提交只落 per-dispatch worktree 检出，design D5；请改用分派检出内的绝对路径）`,
		);
	}
	if (branch !== "" && underSubtree(input.repoRoot, input.worktreeRoot) && !branch.startsWith("workbench/")) {
		throw new Error(
			`仓 ${input.repoRoot} 是 worktree 检出但当前分支「${branch}」不带 workbench/ 前缀——拒绝提交（防误在默认分支提交，design D5 fail-loud）。`,
		);
	}
	const clean = (
		await runGit(["status", "--porcelain", "--", ...input.pathspecs], input.repoRoot, input.timeoutMs)
	).stdout.trim();
	const allInHead = (
		await Promise.all(
			input.pathspecs.map((pathspec) => gitOk(runGit, ["cat-file", "-e", `HEAD:${pathspec}`], input.repoRoot, input.timeoutMs)),
		)
	).every(Boolean);
	if (clean === "" && allInHead) {
		return { repoRoot: input.repoRoot, branch, action: "already-committed" };
	}
	await runGit(["add", "--", ...input.pathspecs], input.repoRoot, input.timeoutMs);
	// worktree 提交一律注入（tasks 11.2，真机首跑修订）：有检出记录即注入——联接成功但岛仓 coverage 不达
	// 阈值（20261231-234410-e2：58% < 90%）时钩子 ④ vitest 段同样必拦；主检出仓无记录不注入
	const injectSkip = input.record !== undefined;
	const env = injectSkip ? { ...process.env, SKIP_TESTS: "1" } : undefined;
	// 提交说明追加留痕行（口径同 apply-log）——写旁路文件不动共享 msgFile（多仓计划里主检出仓不注入、
	// 说明不带留痕；旁路文件在 msgFile 同目录，随调用方 executeCommitPlan 的 finally 整目录清理）
	let commitFile = input.msgFile;
	if (injectSkip) {
		commitFile = `${input.msgFile}.skip-tests`;
		const base = readFileSync(input.msgFile, "utf-8").replace(/\n+$/, "");
		writeFileSync(commitFile, `${base}\n\n${SKIP_TESTS_NOTE}\n`, "utf-8");
	}
	const { stdout } = await runGit(["commit", "-F", commitFile, "--", ...input.pathspecs], input.repoRoot, input.timeoutMs, env);
	return {
		repoRoot: input.repoRoot,
		branch,
		action: "committed",
		summary: stdout.split("\n")[0] ?? "",
		...(injectSkip
			? {
					note: `已注入 SKIP_TESTS=1（worktree 提交一律注入，tasks 11.2；${SKIP_TESTS_NOTE}${
						input.record?.nodeModulesLinked === false
							? `；检出 node_modules 联接失败：${input.record?.junctionNote ?? "原因见检出记录"}`
							: ""
					}）`,
				}
			: {}),
	};
}

/** root 是否在 subtreeRoot 之下（resolve 归一；相等不算「之下」）。
 * 导出供 router-commit.ts 主检出路径映射段复用（change fix-router-commit-main-checkout-mapping 任务 2.1：单源不复制）。 */
export function underSubtree(root: string, subtreeRoot: string): boolean {
	const rel = relative(resolve(subtreeRoot), resolve(root));
	return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
