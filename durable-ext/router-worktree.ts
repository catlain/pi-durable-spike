// per-dispatch worktree 检出的建与拆（change durable-router-pr-gate 任务 2.1 / 2.2，design D2 / D3 / D11）。
// 建（createDispatchWorktrees，派单相位调用、批 B 接线）：仓清单 = 外层仓总建 + 条目全文（标题 / 到哪了 /
// 涉及 / 边界）字面命中 manifest 岛全集岛名的岛仓（design D3：程序枚举岛名做纯字符串匹配，确定性、无模型
// 判断；pi-durable-spike 建仓后为第 16 岛、由字面命中自动覆盖）；每仓 `git fetch origin` 后建检出——
// 分支已存在 → `git worktree add <path> <branch>` 不带 -b（审查 M3：add -b 对已存在分支永远失败、重试
// 死循环），否则 `git worktree add -b <branch> <path> origin/<默认分支>`（基点 = fetch 后的
// origin/<默认分支>，默认分支取 origin/HEAD 落 main / master，经 worktree-git.ts originDefaultBranch）；
// 复用判据 = `git worktree list --porcelain` 含路径且分支有效（审查 M3，幂等重试跳过已建成仓）；岛仓建后
// 为检出建 node_modules junction 复用主检出依赖（审查 M7：守卫 ④ vitest 段需要依赖；联接失败记留痕，
// 提交时据此注入 SKIP_TESTS=1，批 C 消费）。任一仓 git 失败即中止（同 executeCommitPlan 口径），已建成
// 仓如实随结果返回——重试时被复用判据跳过。
// backlog 镜像步（change dispatch-worktree-backlog-mirror，design D1 / D3 / D4）：外层仓分支在 linkSdkLink 之后、
// **仅 !reusable（本次实际 worktree add）时**把主检出簇根 `.pi/backlog/` 实体复制到检出簇根 `.pi/backlog/`
// （worktree-backlog-mirror.ts）——复用检出跳过（防 gate 补建入口重入抹掉 owner 未提交的条目改动）；源缺失不写键、
// 复制失败落 backlogMirrored=false + note 并在结果 text 追加留痕行，不阻断（ok 仍为 true）。
// 拆（removeDispatchWorktrees，收口 / 打回重置时调用、批 C 接线）：逐仓先断 node_modules junction
// （审查 M7：防 `git worktree remove --force` 贯穿联接误删主检出依赖）再 `git worktree remove --force
// <path>` + `git -C <repoRoot> branch -D <branch>`，顺序先岛仓后外层仓（design D11：岛仓检出挂在外层
// 仓检出目录里，外层先删会让岛仓 worktree 的 gitdir 引用失效）；已不存在即跳过（幂等）；失败返回留痕
// 文案不抛（design D11：清理失败不改收口结果，下一轮对账重试）。
// 收口清理 fallback（change fix-router-reconcile-doc-close-gaps 任务 3.2，design D4）：② `worktree remove
// --force` 抛错或 exit 0 但 `existsSync(record.path)` 仍真（真机实证：git 认为已摘掉、junction 残留）
// → 断外层仓检出 `_sdk-link` junction 后递归删 `record.path`（`removeDir` 缺省 rmSync recursive；
// `node_modules` 已由步骤 ① 在 remove 前断过、断链失败已 continue，fallback 不再重断）；断链失败该仓跳过
// fallback，删失败只 push 留痕行不抛（`ok` 全文扫「失败」据此为 false → cleanupNote 留痕、下轮重试）。
// 删成功只 push 成功行（remove 抛错原文不留，清理视同成功）；fallback 也失败且 removeError 在 → 保留
// remove 抛错原文 + 另 push fallback 失败行。fallback 删成功后再 `git worktree prune`（落到 remove 抛错
// 时 `.git/worktrees/<name>` 元数据残留，不 prune 则 ③ branch -D 报 used by worktree 落 catch、ok 又变 false）；
// prune 自有 try/catch 隔离（verify R2 N1）：抛错只 push 一行 prune 失败留痕，不跳 ③、不与成功行并存。
// 安全隔离（任务书硬约束）：git 执行面、junction 建立、仓根解析、manifest 路径、WORKTREE_ROOT 一律经
// 可注入接口（缺省 = 真实路径）；测试注入临时 bare 仓与临时检出，不碰真实仓。git 执行面 / 联接 / 路径
// helpers 与注入面类型在 worktree-git.ts（shepherd 行数阈值拆出）；纯进程边界（无 durable API 依赖），
// 临时 git 仓内可独立测试（同 router-commit.ts 先例）。
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WorktreeRecord } from "./dispatch-record.ts";
import { CLUSTER_REL_SEG, CLUSTER_ROOT, MAIN_REPO_ROOT, OUTER_REPO_SLUG, WORKBENCH_MANIFEST_PATH, WORKTREE_ROOT } from "./paths.ts";
import {
	defaultGit,
	describeError,
	gitOk,
	defaultReadManifest,
	originDefaultBranch,
	readIslands,
	samePath,
	worktreeListed,
	WORKTREE_TIMEOUT_MS,
} from "./worktree-git.ts";
import {
	defaultSymlinkNodeModules,
	defaultSymlinkSdkLink,
	defaultUnlinkNodeModules,
	linkNodeModules,
	linkSdkLink,
	lstatSyncSafe,
} from "./worktree-junction.ts";
import { defaultCopyDir, mirrorBacklog } from "./worktree-backlog-mirror.ts";
import type {
	CreateWorktreesOptions,
	CreateWorktreesResult,
	RemoveWorktreesOptions,
	RemoveWorktreesResult,
	WorktreeGitRunner,
} from "./worktree-types.ts";

// 簇根相对段的路径部件（paths.ts:28 CLUSTER_REL_SEG 单源，斜杠分隔 → 路径段；不另写 "git"/"github.com"/"catlain" 字面量）
const CLUSTER_REL_PARTS = CLUSTER_REL_SEG.split("/");

/**
 * 建 per-dispatch worktree 检出（任务 2.1；仓清单口径详见文件头）。entryText = 挂账条目全文
 * （标题 / 到哪了 / 涉及 / 边界），调用方读文件传入（批 B 接线）；任一仓失败即中止，已建成仓随结果返回。
 */
export async function createDispatchWorktrees(
	dispatchId: string,
	entryText: string,
	options: CreateWorktreesOptions = {},
): Promise<CreateWorktreesResult> {
	const worktreeRoot = options.worktreeRoot ?? WORKTREE_ROOT;
	const mainRepoRoot = options.mainRepoRoot ?? MAIN_REPO_ROOT;
	const mainClusterRoot = options.mainClusterRoot ?? CLUSTER_ROOT;
	const runGit = options.runGit ?? defaultGit;
	const gitTimeoutMs = options.gitTimeoutMs ?? WORKTREE_TIMEOUT_MS;
	const symlinkNodeModules = options.symlinkNodeModules ?? defaultSymlinkNodeModules;
	const symlinkSdkLink = options.symlinkSdkLink ?? defaultSymlinkSdkLink;
	const copyDir = options.copyDir ?? defaultCopyDir;
	// ① manifest 岛全集 → 条目全文字面命中（design D3；manifest 单源在簇根，批 B 实证见 paths.ts）
	const manifestPath = options.manifestPath ?? WORKBENCH_MANIFEST_PATH;
	const islands = readIslands(options.readManifest ?? defaultReadManifest, manifestPath);
	if (typeof islands === "string") return { ok: false, text: `读取 manifest 岛清单失败：${islands}`, worktrees: [] };
	const hitIslands = islands.filter((name) => entryText.includes(name));
	// ② 仓清单：外层仓总建 + 命中岛仓（design D2 / D3；岛仓检出同构挂载在检出簇根下）
	const outerPath = resolve(worktreeRoot, `workbench-${dispatchId}`);
	const repos = [
		{ slug: OUTER_REPO_SLUG, repoRoot: resolve(mainRepoRoot), wtPath: outerPath, island: undefined },
		...hitIslands.map((island: string) => ({
			slug: island,
			repoRoot: resolve(mainClusterRoot, island),
			wtPath: resolve(outerPath, ...CLUSTER_REL_PARTS, island),
			island,
		})),
	];
	// ③ 逐仓：fetch → 默认分支 → 复用判据 → 建检出 → 岛仓 junction（任一失败即中止，已建成仓随结果返回）
	const built: WorktreeRecord[] = [];
	for (const repo of repos) {
		const branch = `workbench/${dispatchId}-${repo.slug}`;
		try {
			await runGit(["fetch", "origin"], repo.repoRoot, gitTimeoutMs);
			const defaultBranch = await originDefaultBranch(runGit, repo.repoRoot, gitTimeoutMs, {
				mainRepoRoot,
				manifestPath,
				readManifest: options.readManifest,
			});
			const reusable = await reusableWorktree(runGit, repo.repoRoot, repo.wtPath, branch, gitTimeoutMs);
			if (!reusable) {
				// 分支已存在 → 不带 -b 复用该分支（审查 M3）；不存在 → -b 新建，基点 origin/<默认分支>（design D2）
				const branchExists = await gitOk(runGit, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo.repoRoot, gitTimeoutMs);
				if (branchExists) await runGit(["worktree", "add", repo.wtPath, branch], repo.repoRoot, gitTimeoutMs);
				else await runGit(["worktree", "add", "-b", branch, repo.wtPath, `origin/${defaultBranch}`], repo.repoRoot, gitTimeoutMs);
			}
			const record: WorktreeRecord = { repoRoot: repo.repoRoot, path: repo.wtPath, branch };
			if (repo.island !== undefined) {
				// 岛仓：建 node_modules junction 复用主检出依赖（审查 M7；成败落盘 WorktreeRecord，约束 4）
				linkNodeModules(mainClusterRoot, repo.island, repo.wtPath, record, symlinkNodeModules);
			} else {
				// 外层仓：检出簇根（检出内与主检出同构相对位置 = CLUSTER_REL_SEG）缺 _sdk-link 时建联接
				// （任务 2.2，design D10；门禁 typecheck / 契约测试依赖）；成败落盘 sdkLinkLinked / sdkLinkNote，
				// 失败留痕不阻断；junction 在 worktree 内，随 worktree remove 自然消解
				linkSdkLink(mainClusterRoot, resolve(repo.wtPath, ...CLUSTER_REL_PARTS), record, symlinkSdkLink);
				// backlog 镜像只在本次实际建检出时（design D4 触发口径；复用检出不动既有副本）
				if (!reusable) mirrorBacklog(mainClusterRoot, resolve(repo.wtPath, ...CLUSTER_REL_PARTS), record, copyDir);
			}
			built.push(record);
		} catch (error) {
			const done = built.length > 0 ? `已建成的检出（重试时经复用判据跳过）：\n${built.map((r) => `${r.path}（${r.branch}）`).join("\n")}\n` : "";
			return {
				ok: false,
				text: `${done}仓 ${repo.repoRoot} 建 worktree 检出失败（分支 ${branch}；全文如下）：\n${describeError(error)}`,
				worktrees: built,
			};
		}
	}
	// 镜像失败留痕行（design D4）：追加在检出清单之后，不改变 ok
	const mirrorNotes = built.filter((r) => r.backlogMirrored === false).map((r) => `backlog 镜像未完成（${r.path}）：${r.backlogMirrorNote ?? ""}`);
	return { ok: true, text: [...built.map((r) => `${r.path}（${r.branch}）`), ...mirrorNotes].join("\n"), worktrees: built };
}

/**
 * 拆 per-dispatch worktree 检出（任务 2.2；顺序与幂等口径详见文件头）。失败返回留痕文案不抛；
 * 逐仓独立推进——断链失败该仓跳过 remove（防误删主检出依赖）、其余仓照常。
 */
export async function removeDispatchWorktrees(
	_dispatchId: string,
	worktrees: readonly WorktreeRecord[],
	options: RemoveWorktreesOptions = {},
): Promise<RemoveWorktreesResult> {
	const mainRepoRoot = resolve(options.mainRepoRoot ?? MAIN_REPO_ROOT);
	const runGit = options.runGit ?? defaultGit;
	const gitTimeoutMs = options.gitTimeoutMs ?? WORKTREE_TIMEOUT_MS;
	const unlinkNodeModules = options.unlinkNodeModules ?? defaultUnlinkNodeModules;
	const removeDir = options.removeDir ?? defaultRemoveDir;
	// 先岛仓后外层仓（design D11）：外层仓 = repoRoot === mainRepoRoot
	const ordered = [...worktrees].sort(
		(a, b) => Number(samePath(a.repoRoot, mainRepoRoot)) - Number(samePath(b.repoRoot, mainRepoRoot)),
	);
	const lines: string[] = [];
	for (const record of ordered) {
		try {
			// ① 先断 node_modules junction（审查 M7）：只对联接断链（检出内实体目录不是联接，随 remove --force
			// 一并删除、不触主检出）；断链失败 → 该仓跳过 remove（防误删主检出依赖）
			const junctionPath = join(record.path, "node_modules");
			const junctionStat = lstatSyncSafe(junctionPath);
			if (junctionStat !== undefined && junctionStat.isSymbolicLink()) {
				try {
					unlinkNodeModules(junctionPath);
				} catch (error) {
					lines.push(`${record.path}: 断 node_modules 联接失败（跳过该仓 remove 防误删主检出依赖）：${describeError(error)}`);
					continue;
				}
			}
			// ② worktree 已不在 list → 跳过 remove（幂等）；在 → remove --force（内部 try/catch 得 removeError：
			// 抛错不立即 continue，仍走 ③ 与下方 fallback 判定——design D4 单一出口）
			let removeError: unknown;
			if (await worktreeListed(runGit, record.repoRoot, record.path, gitTimeoutMs)) {
				try {
					await runGit(["worktree", "remove", "--force", record.path], record.repoRoot, gitTimeoutMs);
				} catch (error) {
					removeError = error;
				}
			}
			// ②.5 fallback（design D4）：两路入口（remove 抛错 / remove 未抛错但目录残留）同归此处。
			// remove 抛错原文只在 fallback 也失败时保留（cleanupNote 留痕素材）；fallback 删成功 = 清理视同成功。
			// **成功行延迟到 ②.6 prune 之后才 push（verify R3 OMISSION-1）**：prune 抛错时不得与「清理成功」
			// 行并存（否则同仓两条相反文案）——故此处只记 fallback 结果，成功行在 prune 成功后才入 lines。
			let fallbackOk = false;
			let fallbackSuccessLine: string | undefined;
			if (existsSync(record.path)) {
				const fallback = fallbackRemoveWorktreeDir(record.path, removeDir, unlinkNodeModules);
				if (!fallback.ok && removeError !== undefined) {
					lines.push(`${record.path}: worktree remove 失败：${describeError(removeError)}`);
				}
				fallbackOk = fallback.ok;
				if (fallback.ok) fallbackSuccessLine = fallback.line;
				else lines.push(fallback.line);
			}
			// ②.6 fallback 删了目录但 remove 抛过错 → `.git/worktrees/<name>` 元数据仍在（git 认为检出还挂着），
			// ③ branch -D 会报 cannot delete branch … used by worktree → 落最外层 catch 又变 ok=false。
			// 故 fallback 成功后先 prune 元数据。**自有 try/catch 隔离（verify R2 N1）**：prune 抛错不得跳 ③、
			// 不得与「清理成功」行并存（verify R3 OMISSION-1：成功行延迟入 lines）——抛错只 push 一行 prune
			// 失败留痕，`ok` 据此为 false（→ cleanupNote 留痕、下轮 retryWorktreeCleanup 重试，既有口径）。
			let pruneOk = true;
			if (fallbackOk) {
				try {
					await runGit(["worktree", "prune"], record.repoRoot, gitTimeoutMs);
				} catch (error) {
					pruneOk = false;
					lines.push(`${record.path}: 清理 worktree 元数据（prune）失败（继续删分支）：${describeError(error)}`);
				}
			}
			// fallback 成功行：prune 也成功才入 lines（prune 抛错时不得与失败行并存）
			if (fallbackSuccessLine !== undefined && pruneOk) lines.push(fallbackSuccessLine);
			// ③ 删本地工作分支（已不存在即跳过；远端分支不删——由合并操作者决定，design D11）
			const branchExists = await gitOk(runGit, ["show-ref", "--verify", "--quiet", `refs/heads/${record.branch}`], record.repoRoot, gitTimeoutMs);
			if (branchExists) await runGit(["branch", "-D", record.branch], record.repoRoot, gitTimeoutMs);
			lines.push(`${record.path}（${record.branch}）`);
		} catch (error) {
			lines.push(`${record.path}: 清理失败：${describeError(error)}`);
		}
	}
	return { ok: lines.every((line) => !line.includes("失败")), text: lines.join("\n") };
}

/** fallback 缺省删除面：rmSync 带 recursive（junction 归目录类，无 recursive 抛 ERR_FS_EISDIR）。 */
function defaultRemoveDir(normalizedPath: string): void {
	rmSync(normalizedPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/**
 * fallback 断链 + 删目录（change fix-router-reconcile-doc-close-gaps 任务 3.2，design D4）：
 * 先断外层仓检出 `_sdk-link` junction（路径 `join(record.path, …CLUSTER_REL_PARTS, "_sdk-link")`
 * ——`linkSdkLink` 建在那里，不是 `record.path/_sdk-link`；防 `rmSync recursive` 贯穿 junction 目标误删
 * 主检出依赖）→ `removeDir(record.path)`。断链失败该仓跳过 fallback、删失败返回含「失败」的留痕行（均不抛，
 * `ok` 据此为 false）；`ok` 独立回传（不再靠调用方外推）——删成功 = true，`removeDispatchWorktrees` 据此
 * 决定是否保留 remove 抛错原文与是否 prune worktree 元数据。
 */
function fallbackRemoveWorktreeDir(
	recordPath: string,
	removeDir: (path: string) => void,
	unlinkNodeModules: (path: string) => void,
): { line: string; ok: boolean } {
	const sdkLinkPath = join(recordPath, ...CLUSTER_REL_PARTS, "_sdk-link");
	if (lstatSyncSafe(sdkLinkPath)?.isSymbolicLink() === true) {
		try {
			unlinkNodeModules(sdkLinkPath);
		} catch (error) {
			return { line: `${recordPath}: 断 _sdk-link 联接失败（跳过该仓 fallback 防误删主检出依赖）：${describeError(error)}`, ok: false };
		}
	}
	try {
		removeDir(recordPath);
		return { line: `${recordPath}：检出不在了，清理成功`, ok: true };
	} catch (error) {
		return { line: `${recordPath}: 清理失败：${describeError(error)}`, ok: false };
	}
}

/** 复用判据（审查 M3）：worktree list --porcelain 含该路径 且 分支有效。 */
async function reusableWorktree(runGit: WorktreeGitRunner, repoRoot: string, wtPath: string, branch: string, timeoutMs: number): Promise<boolean> {
	if (!(await worktreeListed(runGit, repoRoot, wtPath, timeoutMs))) return false;
	return gitOk(runGit, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot, timeoutMs);
}
