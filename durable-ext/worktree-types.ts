// worktree 建拆的注入面与结果类型（change durable-router-pr-gate 任务 2.1 / 2.2；纯类型零运行时，
// 从 worktree-git.ts / router-worktree.ts 拆出——shepherd 行数阈值；实现在 router-worktree.ts，
// git 执行面 / 联接 / 路径 helpers 在 worktree-git.ts）。
// 安全隔离（任务书硬约束）：git 执行面、junction 建立与断链、仓根解析、manifest 路径、WORKTREE_ROOT
// 一律经可注入接口（缺省值 = 真实路径与真实执行），测试注入临时 bare 仓与临时检出，不碰真实仓。

/** manifest 岛清单的读取形态（只消费 islands / protectedBranch 字段；结构以 scripts/bootstrap/manifest.json 实读为准）。 */
export type ManifestJson = { islands?: unknown; protectedBranch?: Record<string, string | undefined> };

/** 默认分支解析的 manifest 回退面（任务批 B 约束 6；origin/HEAD 缺失时读 manifest protectedBranch）。 */
export type DefaultBranchOptions = {
	/** 外层仓主检出根（缺省 MAIN_REPO_ROOT；repoRoot 等于此根 → 取 agentHome 键，否则按仓目录名查岛键）。 */
	readonly mainRepoRoot?: string;
	/** manifest 路径（缺省 WORKBENCH_MANIFEST_PATH = 簇根 scripts/bootstrap/manifest.json）。 */
	readonly manifestPath?: string;
	/** manifest 读取（缺省 readFileSync + JSON.parse）。 */
	readonly readManifest?: (path: string) => ManifestJson;
};

/** git 执行面（可注入：测试注入假实现或对临时仓的真执行；缺省 execFile git；env 可选——SKIP_TESTS 注入透传钩子）。 */
export type WorktreeGitRunner = (
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
	env?: NodeJS.ProcessEnv,
) => Promise<{ stdout: string; stderr: string }>;

/** node_modules junction 建立面（缺省 fs.symlinkSync(target, path, "junction")）。 */
export type SymlinkNodeModules = (target: string, path: string) => void;

/** _sdk-link junction 建立面（任务 2.2，同形 SymlinkNodeModules 先例；缺省经 scripts/sdk-link.mjs ensureSdkLink）。 */
export type SymlinkSdkLink = (target: string, path: string) => void;

/** node_modules junction 断链面（缺省：rmSync 只移除联接本身）。 */
export type UnlinkNodeModules = (path: string) => void;

/** createDispatchWorktrees 的注入面（缺省值 = 真实路径与真实执行）。 */
export type CreateWorktreesOptions = {
	/** worktree 检出总根（缺省 WORKTREE_ROOT）。 */
	readonly worktreeRoot?: string;
	/** 外层仓主检出根（缺省 MAIN_REPO_ROOT）。 */
	readonly mainRepoRoot?: string;
	/** 岛仓主检出的父目录（主检出的簇根，缺省 CLUSTER_ROOT；junction 目标 = <此根>/<岛名>/node_modules）。 */
	readonly mainClusterRoot?: string;
	/** manifest 路径（缺省 WORKBENCH_MANIFEST_PATH = 簇根 scripts/bootstrap/manifest.json，批 B 实证单源在簇根）。 */
	readonly manifestPath?: string;
	/** manifest 读取（缺省 readFileSync + JSON.parse）。 */
	readonly readManifest?: (path: string) => ManifestJson;
	/** git 执行面（缺省真 git）。 */
	readonly runGit?: WorktreeGitRunner;
	/** node_modules junction 建立面（缺省 fs.symlinkSync junction）。 */
	readonly symlinkNodeModules?: SymlinkNodeModules;
	/** _sdk-link junction 建立面（任务 2.2；缺省经 scripts/sdk-link.mjs ensureSdkLink——target = SDK 真身路径）。 */
	readonly symlinkSdkLink?: SymlinkSdkLink;
	/** 目录复制面（change dispatch-worktree-backlog-mirror，design D5：缺省真实 fs 递归覆盖复制、不预删——测试注入假面 / spy）。 */
	readonly copyDir?: (src: string, dest: string) => void;
	/** 单个 git 命令超时（缺省 WORKTREE_TIMEOUT_MS）。 */
	readonly gitTimeoutMs?: number;
};

/** removeDispatchWorktrees 的注入面（缺省值 = 真实路径与真实执行）。 */
export type RemoveWorktreesOptions = {
	/** 外层仓主检出根（缺省 MAIN_REPO_ROOT；排序判定用：repoRoot 等于此根的排最后）。 */
	readonly mainRepoRoot?: string;
	/** git 执行面（缺省真 git）。 */
	readonly runGit?: WorktreeGitRunner;
	/** node_modules junction 断链面（缺省：lstat 判 symlink 后 rmSync 断链）。 */
	readonly unlinkNodeModules?: UnlinkNodeModules;
	/** fallback 检出目录删除面（缺省 rmSync recursive；测试注入假面用，不真删目录）。 */
	readonly removeDir?: (normalizedPath: string) => void;
	/** 单个 git 命令超时（缺省 WORKTREE_TIMEOUT_MS）。 */
	readonly gitTimeoutMs?: number;
};

/** 建检出的结果：ok=false 时 text 含失败原因与 stdout+stderr 全文；worktrees 始终带已建成仓（可落盘）。 */
export type CreateWorktreesResult = {
	readonly ok: boolean;
	readonly text: string;
	readonly worktrees: import("./dispatch-record.ts").WorktreeRecord[];
};

/** 拆检出的结果：ok=false 时 text 含失败原因与 stdout+stderr 全文（cleanupNote 留痕素材，不抛）。 */
export type RemoveWorktreesResult = {
	readonly ok: boolean;
	readonly text: string;
};
