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
// change worktree-cluster-sdk-link 任务 2.1–2.5：检出簇根（`<worktree 根>/workbench-<id>/git/github.com/
// catlain/`）建 `_sdk-link` junction，复用主检出簇根 `_sdk-link` 的**既有目标**（不重新探测宿主：不跑
// `npm root -g`，ADR-0086 把宿主探测收敛在 scripts/sdk-link.mjs；主检出那条链接是唯一事实源）；`_sdk-link`
// 落在 `.gitignore` 的 `git/github.com/catlain/*` 整块 ignore 之下（同 node_modules 规则）——不显示 untracked、
// 无需额外处理（design R2 已实测定论）。
// 拆（removeDispatchWorktrees，收口 / 打回重置时调用、批 C 接线）：逐仓先断 node_modules junction
// （审查 M7：防 `git worktree remove --force` 贯穿联接误删主检出依赖）再 `git worktree remove --force
// <path>` + `git -C <repoRoot> branch -D <branch>`，顺序先岛仓后外层仓（design D11：岛仓检出挂在外层
// 仓检出目录里，外层先删会让岛仓 worktree 的 gitdir 引用失效）；已不存在即跳过（幂等）；失败返回留痕
// 文案不抛（design D11：清理失败不改收口结果，下一轮对账重试）。
// 安全隔离（任务书硬约束）：git 执行面、junction 建立、仓根解析、manifest 路径、WORKTREE_ROOT 一律经
// 可注入接口（缺省 = 真实路径）；测试注入临时 bare 仓与临时检出，不碰真实仓。git 执行面 / 联接 / 路径
// helpers 与注入面类型在 worktree-git.ts（shepherd 行数阈值拆出）；纯进程边界（无 durable API 依赖），
// 临时 git 仓内可独立测试（同 router-commit.ts 先例）。
import { join, resolve } from "node:path";
import type { WorktreeRecord } from "./dispatch-record.ts";
import { CLUSTER_ROOT, MAIN_REPO_ROOT, OUTER_REPO_SLUG, WORKBENCH_MANIFEST_PATH, WORKTREE_ROOT } from "./paths.ts";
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
	defaultUnlinkNodeModules,
	ensureClusterRootSdkLink,
	linkNodeModules,
	lstatSyncSafe,
	unlinkSdkLink,
} from "./worktree-junction.ts";
import type {
	CreateWorktreesOptions,
	CreateWorktreesResult,
	RemoveWorktreesOptions,
	RemoveWorktreesResult,
	WorktreeGitRunner,
} from "./worktree-types.ts";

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
	// ① manifest 岛全集 → 条目全文字面命中（design D3；manifest 单源在簇根，批 B 实证见 paths.ts）
	const manifestPath = options.manifestPath ?? WORKBENCH_MANIFEST_PATH;
	const islands = readIslands(options.readManifest ?? defaultReadManifest, manifestPath);
	if (typeof islands === "string") return { ok: false, text: `读取 manifest 岛清单失败：${islands}`, worktrees: [] };
	const hitIslands = islands.filter((name) => entryText.includes(name));
	// ② 仓清单：外层仓总建 + 命中岛仓（design D2 / D3；岛仓检出同构挂载在检出簇根下）
	const outerPath = resolve(worktreeRoot, `workbench-${dispatchId}`);
	// 检出簇根（任务 2.1）：从 outerPath 现派生——paths.ts 的 dispatchClusterRoot(dispatchId) 硬编码
	// WORKTREE_ROOT，在注入式 worktreeRoot 下不可用（design Context）
	const wtClusterRoot = resolve(outerPath, "git", "github.com", "catlain");
	const repos = [
		{ slug: OUTER_REPO_SLUG, repoRoot: resolve(mainRepoRoot), wtPath: outerPath, island: undefined },
		...hitIslands.map((island: string) => ({
			slug: island,
			repoRoot: resolve(mainClusterRoot, island),
			wtPath: resolve(wtClusterRoot, island),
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
				// 外层仓那条 record（repo.island === undefined）承载簇根 `_sdk-link` 的落盘留痕（任务 2.5，design
				// D5）：簇根路径是外层仓 record.path 下两级子目录，物理落点归这一条 record。目标取主检出簇根
				// `_sdk-link` 的既有目标（任务 2.2，不探测宿主）；目标不可得 / 建链失败 / 已存在实体一律留痕不抛
				// （任务 2.3 / 2.4，linkSdkLink 口径同 linkNodeModules）——建检出照常成功。
				// 批 2 补正：簇根目录先落 mkdirSync(recursive) 兜底（簇根目录不必然存在 → symlink ENOENT，
				// 详见 worktree-junction.ts 的 ensureClusterRootSdkLink）。
				ensureClusterRootSdkLink(mainClusterRoot, wtClusterRoot, record, symlinkNodeModules);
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
	return { ok: true, text: built.map((r) => `${r.path}（${r.branch}）`).join("\n"), worktrees: built };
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
			// ①-b 外层仓那一条（判据 = samePath(record.repoRoot, mainRepoRoot)，与上面 ordered 排序同一个谓词；不给
			// record 加标记）再断检出簇根 `_sdk-link`（change worktree-cluster-sdk-link 任务 3.1 / 3.2，design D5）：
			// 簇根 = 外层仓 record.path 下两级子目录（`<record.path>/git/github.com/catlain/`），**不是 record.path 本身**。
			// 时机 = 断 node_modules 之后、`git worktree remove` 之前（先断防 remove --force 贯穿联接误删宿主 SDK）。
			// unlinkSdkLink 内部已 lstat 判联接（不存在 / 非联接即无操作 → 幂等，任务 3.1「链不存在即跳过」）；
			// 断链抛错上抛到此接住 → 留痕（文案含「失败」二字，`ok` 判据见本节末尾 lines.every）+ 跳过该仓 remove。
			if (samePath(record.repoRoot, mainRepoRoot)) {
				try {
					unlinkSdkLink(join(record.path, "git", "github.com", "catlain", "_sdk-link"), unlinkNodeModules);
				} catch (error) {
					lines.push(`${record.path}: 断簇根 _sdk-link 联接失败（跳过该仓 remove 防误删宿主 SDK）：${describeError(error)}`);
					continue;
				}
			}
			// ② worktree 已不在 list → 跳过 remove（幂等）；在 → remove --force
			if (await worktreeListed(runGit, record.repoRoot, record.path, gitTimeoutMs)) {
				await runGit(["worktree", "remove", "--force", record.path], record.repoRoot, gitTimeoutMs);
			}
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

/** 复用判据（审查 M3）：worktree list --porcelain 含该路径 且 分支有效。 */
async function reusableWorktree(runGit: WorktreeGitRunner, repoRoot: string, wtPath: string, branch: string, timeoutMs: number): Promise<boolean> {
	if (!(await worktreeListed(runGit, repoRoot, wtPath, timeoutMs))) return false;
	return gitOk(runGit, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot, timeoutMs);
}
