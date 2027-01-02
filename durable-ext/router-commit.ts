// 提交计划执行（change durable-router-owner-worker 批 R1 任务 6.10 ⑤，design D15 ⑤）。
// router 会话裁决 approve 时给出提交计划 commit: { files, message }（只列本条目产物、排除他方在途
// 改动），程序（gate 相位）按计划执行：对每个文件定位所在仓（`git -C <目录> rev-parse --show-toplevel`）
// → 按仓分组 → 每仓一次 `git add -- <pathspec…>` + `git commit -F <msg 文件> -- <pathspec…>`。
// 口径（任务书环境注记 + spec「完成检查通过后提交计划由程序执行」）：
// - 提交计划里的路径先做合法性校验：非绝对路径 / 含 .. 段穿越 / 不在允许根之下 → 拒绝执行，按提交失败处置；
// - commit message 写临时文件（UTF-8）经 -F 传入（shell 无关、多行安全）；执行后删除临时文件；
// - pathspec 用相对仓根的路径（git -C 仓根的口径，posix 斜杠归一）；
// - 多仓逐仓执行，任一仓失败即中止并按提交失败返回（已成功的仓如实留在留痕文本里，不回滚——
//   回滚不在设计内）；
// - 经提交守卫钩子（外层仓 .git/hooks/pre-commit 链）；被拦截 / 失败时 stdout+stderr 全文进留痕文本，
//   由调用方（router-done-gate.ts）投回 router 会话重新出计划；
// - 每个 git 命令带明确超时（COMMIT_TIMEOUT_MS，含 vitest 段的守卫钩子可能很慢），超时归入提交失败。
// change durable-router-pr-gate 任务 3.1（design D5）三处换装：
// ① 允许根扩为「主仓 ~/.pi/agent + worktree 总根 ~/.pi/agent.worktrees」（defaultAllowRoots）——提交计划
//    的文件在 worktree 检出里；
// ② toplevel 落在 worktree 总根之下 → 断言当前分支带 workbench/ 前缀（否则按提交失败处置，fail-loud）；
// ③ 幂等重试（审查 M2）：工作区干净且 files 全在分支 HEAD → 跳过 add / commit 直接进 push 与提 PR；
// ④ worktree 提交一律注入 SKIP_TESTS=1（有检出记录即注入，主检出仓无记录不注入；tasks 11.2 真机首跑
//    修订：联接成功但岛仓 coverage 不达阈值时 ④ 段同样必拦）并在提交说明追加留痕行；
// ⑤ 逐仓结果随 CommitExecution.repos 返回（组合入口 router-pr.ts 据此 push + createPr；幂等跳过的仓
//    同样返回——push 幂等，PR 已提时由 existingPrs / already-exists 识别复用）。
// 仓级细节（断言 / 幂等判据 / SKIP_TESTS 注入）在 router-commit-repo.ts（shepherd 行数阈值拆出）。
// change fix-router-commit-main-checkout-mapping（design D1）⑥ 主检出路径映射：files 落在主仓根（mainRepoRoot，缺省 MAIN_REPO_ROOT）下时
//    按本 dispatch WorktreeRecord（repoRoot → path，多命中取 repoRoot 最长者）改写到分派检出（只读 rev-parse 归属核验 + existsSync），
//    映射不到即整份拒绝（零写 git 命令）——映射后 SKIP_TESTS 注入 / 前缀断言 / 幂等按 worktree 语义天然生效，既有流程零改动。
// 纯进程边界（无 durable API 依赖），临时 git 仓内可独立测试。
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WorktreeRecord } from "./dispatch-record.ts";
import { MAIN_REPO_ROOT, WORKTREE_ROOT } from "./paths.ts";
import { commitRepoGroup, underSubtree } from "./router-commit-repo.ts";
import type { RepoCommitOutcome } from "./router-commit-repo.ts";
import { defaultGit, describeError, samePath } from "./worktree-git.ts";
import type { WorktreeGitRunner } from "./worktree-types.ts";

export type { RepoCommitOutcome };

/** 单个 git 命令的超时（ms；守卫钩子的 vitest 段可能很慢，给足量级；超时归入提交失败）。 */
export const COMMIT_TIMEOUT_MS = 10 * 60 * 1000;

/** 提交计划的程序侧入参（与 GateRuling.commit 同构）。 */
export type CommitPlanInput = {
	readonly files: readonly string[];
	readonly message: string;
};

/** 执行结果：ok=false 时 text 含失败原因与 stdout+stderr 全文（投回 router 会话的素材）。 */
export type CommitExecution = {
	readonly ok: boolean;
	readonly text: string;
	/** 逐仓结果（ok=true 时必有；组合入口 router-pr.ts 据此 push + createPr）。 */
	readonly repos?: readonly RepoCommitOutcome[];
};

/** 允许根缺省（任务 3.1，design D5）：主仓 ~/.pi/agent + worktree 总根 ~/.pi/agent.worktrees。
 * done 链 / stage 链共用（批 K 任务 10.1：done 链不再传 allowRoot，单数入口 defaultAllowRoot 已删）。 */
export function defaultAllowRoots(): readonly string[] {
	return [resolve(MAIN_REPO_ROOT), resolve(WORKTREE_ROOT)];
}

/**
 * 路径合法性校验：非绝对路径 / 含 .. 段穿越 / 不在任一允许根之下 → 拒绝原因；合法返回 undefined。
 * allowRoot 接受单根（旧口径）或多根（任务 3.1 双根）；路径等于根自身不算「之下」。
 */
export function invalidPathReason(path: string, allowRoot: string | readonly string[]): string | undefined {
	if (!isAbsolute(path)) return `非绝对路径：${path}`;
	if (path.split(/[\\/]/).includes("..")) return `含 .. 路径段（穿越拒绝）：${path}`;
	const resolved = resolve(path);
	const roots = (Array.isArray(allowRoot) ? [...allowRoot] : [allowRoot]).map((root) => resolve(root));
	const inside = roots.some((root) => {
		const rel = relative(root, resolved);
		return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
	});
	if (!inside) return `不在允许根 ${roots.join(" / ")} 之下：${path}`;
	return undefined;
}

/** 执行提交计划（按文件所在仓分组逐仓提交；断言 / 幂等 / SKIP_TESTS 注入见 router-commit-repo.ts 文件头）。 */
export async function executeCommitPlan(
	plan: CommitPlanInput,
	options: {
		readonly allowRoot?: string | readonly string[];
		readonly timeoutMs?: number;
		/** worktree 总根（workbench/ 前缀断言作用域；缺省 WORKTREE_ROOT，测试注入临时目录）。 */
		readonly worktreeRoot?: string;
		/** 主仓根（主检出路径映射段与主检出断言的判定根；缺省 MAIN_REPO_ROOT，测试注入临时目录）。 */
		readonly mainRepoRoot?: string;
		/** 检出记录（worktree 提交一律注入 SKIP_TESTS 的判定：有检出记录即注入；按 toplevel 匹配，主检出仓无记录不注入）。 */
		readonly worktrees?: readonly WorktreeRecord[];
		/** git 执行面（缺省 defaultGit；测试注入 spy 断言幂等跳过时 add / commit 未被调用）。 */
		readonly runGit?: WorktreeGitRunner;
	} = {},
): Promise<CommitExecution> {
	const allowRoot = options.allowRoot ?? defaultAllowRoots();
	const timeoutMs = options.timeoutMs ?? COMMIT_TIMEOUT_MS;
	const worktreeRoot = resolve(options.worktreeRoot ?? WORKTREE_ROOT);
	const mainRepoRoot = resolve(options.mainRepoRoot ?? MAIN_REPO_ROOT);
	const runGit = options.runGit ?? defaultGit;
	// ① 合法性校验（任一文件非法 → 整份计划拒绝）
	const violations = plan.files.map((file) => invalidPathReason(file, allowRoot)).filter((reason) => reason !== undefined);
	if (violations.length > 0) {
		return { ok: false, text: `提交计划路径非法，已拒绝执行：\n${violations.join("\n")}` };
	}
	if (plan.files.length === 0) {
		return { ok: false, text: "提交计划 files 为空，已拒绝执行。" };
	}
	// ⑥ 主检出路径映射（design D1）：主仓根下的文件按 WorktreeRecord.repoRoot → path 改写到分派检出；
	// 未命中 / 归属核验不等 / 检出内不存在 → 收进 unmapped，非空整份拒绝（零写 git 命令）
	const worktrees = [...(options.worktrees ?? [])];
	const unmapped: string[] = [];
	const mappedFiles: string[] = [];
	for (const file of plan.files) {
		const resolved = resolve(file);
		if (!underSubtree(resolved, mainRepoRoot)) {
			mappedFiles.push(file);
			continue;
		}
		const record = worktrees
			.filter((entry) => underSubtree(resolved, entry.repoRoot))
			.sort((a, b) => b.repoRoot.length - a.repoRoot.length)[0];
		if (record === undefined) {
			unmapped.push(file);
			continue;
		}
		// 只读归属核验：原路径实际所在仓 = record.repoRoot（岛仓产物不被外层仓 record 兜底）
		let toplevel: string;
		try {
			const { stdout } = await runGit(["rev-parse", "--show-toplevel"], dirname(resolved), timeoutMs);
			toplevel = resolve(stdout.trim());
		} catch (error) {
			return { ok: false, text: `定位文件所在仓失败：${file}\n${describeError(error)}` };
		}
		const target = join(record.path, relative(record.repoRoot, resolved));
		if (!samePath(toplevel, record.repoRoot) || !existsSync(target)) {
			unmapped.push(file);
			continue;
		}
		mappedFiles.push(target);
	}
	if (unmapped.length > 0) {
		return {
			ok: false,
			text: `提交计划文件落在主检出且本分派无对应 worktree 检出记录，已拒绝执行（主检出不是合法提交面；请改用分派检出内的绝对路径——owner 回报里的 worktree 路径；产物须写在分派检出内）：\n${unmapped.join("\n")}`,
		};
	}
	// ② 仓定位与分组（仓根 = rev-parse --show-toplevel；pathspec 归一 posix 斜杠）
	const groups = new Map<string, string[]>();
	for (const file of mappedFiles) {
		const resolved = resolve(file);
		let root: string;
		try {
			const { stdout } = await runGit(["rev-parse", "--show-toplevel"], dirname(resolved), timeoutMs);
			root = resolve(stdout.trim());
		} catch (error) {
			return { ok: false, text: `定位文件所在仓失败：${file}\n${describeError(error)}` };
		}
		const rel = relative(root, resolved).split(sep).join("/");
		const existing = groups.get(root);
		if (existing !== undefined) existing.push(rel);
		else groups.set(root, [rel]);
	}
	// ③ 逐仓执行（message 经临时文件 -F 传入；任一仓失败即中止、已成功仓如实留痕不回滚）
	const msgFile = join(mkdtempSync(join(tmpdir(), "durable-commit-")), "commit-msg.txt");
	writeFileSync(msgFile, plan.message, "utf-8");
	const committed: string[] = [];
	const repos: RepoCommitOutcome[] = [];
	try {
		for (const [root, pathspecs] of groups) {
			try {
				const outcome = await commitRepoGroup({
					repoRoot: root,
					pathspecs,
					msgFile,
					timeoutMs,
					worktreeRoot,
					mainRepoRoot,
					record: options.worktrees?.find((entry) => samePath(entry.path, root)),
					runGit,
				});
				repos.push(outcome);
				committed.push(
					outcome.action === "already-committed"
						? `${root}: 已提交过（工作区干净且产物全在分支 HEAD，幂等跳过 add / commit）`
						: `${root}: ${outcome.summary ?? ""}${outcome.note !== undefined ? `（${outcome.note}）` : ""}`,
				);
			} catch (error) {
				const done = committed.length > 0 ? `已成功提交的仓（不回滚）：\n${committed.join("\n")}\n` : "";
				return {
					ok: false,
					text: `${done}仓 ${root} 提交失败（守卫拦截或 git 出错；全文如下，请据此修正提交计划或裁决 reject）：\n${describeError(error)}`,
				};
			}
		}
	} finally {
		rmSync(dirname(msgFile), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
	return { ok: true, text: committed.join("\n"), repos };
}
