// worktree 检出的 git 执行面与路径 / 联接 helpers（change durable-router-pr-gate 任务 2.1 / 2.2；
// 从 router-worktree.ts 拆出——shepherd 行数阈值，建拆业务流程在 router-worktree.ts）。
// 安全隔离（任务书硬约束）：git 执行面、junction 建立与断链、路径解析一律经可注入接口
// （缺省 = 真实执行），测试注入临时 bare 仓与临时检出，不碰真实仓。
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { MAIN_REPO_ROOT, WORKBENCH_MANIFEST_PATH } from "./paths.ts";
import type {
	DefaultBranchOptions,
	ManifestJson,
	SymlinkNodeModules,
	UnlinkNodeModules,
	WorktreeGitRunner,
} from "./worktree-types.ts";

// 注入面与结果类型单源在 worktree-types.ts（纯类型零运行时）；此处 re-export 保持既有 import 路径不变。
export type {
	DefaultBranchOptions,
	ManifestJson,
	SymlinkNodeModules,
	UnlinkNodeModules,
	WorktreeGitRunner,
	CreateWorktreesOptions,
	RemoveWorktreesOptions,
	CreateWorktreesResult,
	RemoveWorktreesResult,
} from "./worktree-types.ts";

const execFileAsync = promisify(execFile);

/** 单个 git 命令的超时（ms；fetch 可能走网络，给足量级；超时归入该仓失败）。 */
export const WORKTREE_TIMEOUT_MS = 10 * 60 * 1000;

export function defaultReadManifest(path: string): ManifestJson {
	return JSON.parse(readFileSync(path, "utf-8")) as ManifestJson;
}

/** 读 manifest 的 islands 岛名数组；失败返回错误文案（string）。 */
export function readIslands(read: (path: string) => ManifestJson, manifestPath: string): readonly string[] | string {
	let manifest: ManifestJson;
	try {
		manifest = read(manifestPath);
	} catch (error) {
		return describeError(error);
	}
	const islands = manifest.islands;
	if (!Array.isArray(islands) || islands.some((name) => typeof name !== "string")) {
		return `manifest 的 islands 不是字符串数组（${manifestPath}）`;
	}
	return islands as string[];
}

export async function defaultGit(args: readonly string[], cwd: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync("git", args as string[], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

export function defaultSymlinkNodeModules(target: string, path: string): void {
	symlinkSync(target, path, "junction");
}

/** 缺省断链面：rmSync 带 recursive（Node rimraf 对 junction 走 reparse point 分支只摘联接不穿透目标；
 * 无 recursive 会因 junction 归目录类抛 ERR_FS_EISDIR——2026-12-31 探针实挫）。 */
export function defaultUnlinkNodeModules(path: string): void {
	rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** git 命令 exit 0 即 true（--quiet 类探针用；非 0 不抛）。 */
export async function gitOk(runGit: WorktreeGitRunner, args: readonly string[], cwd: string, timeoutMs: number): Promise<boolean> {
	try {
		await runGit(args, cwd, timeoutMs);
		return true;
	} catch {
		return false;
	}
}

/**
 * origin/<默认分支>（origin/HEAD 落 main / master，design D2）：symbolic-ref 短形 origin/main 取尾段；
 * origin/HEAD 缺失或无输出时回退 manifest protectedBranch（批 B 约束 6：git init + remote add 建的仓没有该
 * ref——外层仓取 agentHome 键、岛仓按仓目录名查、未命中取 default 键，两者皆无才报错留痕）。
 */
export async function originDefaultBranch(
	runGit: WorktreeGitRunner,
	repoRoot: string,
	timeoutMs: number,
	options: DefaultBranchOptions = {},
): Promise<string> {
	try {
		const { stdout } = await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repoRoot, timeoutMs);
		const ref = stdout.trim();
		const tail = ref.split("/").pop() ?? "";
		if (ref !== "" && tail !== "" && tail !== "HEAD") return tail;
	} catch {
		// origin/HEAD 缺失（symbolic-ref 报错）→ 落 manifest 回退
	}
	const mainRepoRoot = resolve(options.mainRepoRoot ?? MAIN_REPO_ROOT);
	const manifestPath = options.manifestPath ?? WORKBENCH_MANIFEST_PATH;
	const manifest = (options.readManifest ?? defaultReadManifest)(manifestPath);
	const table = manifest.protectedBranch;
	if (typeof table === "object" && table !== null) {
		const key = samePath(repoRoot, mainRepoRoot) ? "agentHome" : basename(resolve(repoRoot));
		const value = table[key];
		if (typeof value === "string" && value !== "") return value;
		const fallback = table.default;
		if (typeof fallback === "string" && fallback !== "") return fallback;
	}
	throw new Error(`origin/HEAD 未设置且 manifest 无 protectedBranch 可回退（仓 ${repoRoot}；manifest ${manifestPath}）`);
}

/** worktree list --porcelain 是否含该路径（路径比较 resolve 归一，Windows 另做大小写归一）。 */
export async function worktreeListed(runGit: WorktreeGitRunner, repoRoot: string, wtPath: string, timeoutMs: number): Promise<boolean> {
	const { stdout } = await runGit(["worktree", "list", "--porcelain"], repoRoot, timeoutMs);
	return stdout
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length).trim())
		.some((listed) => samePath(listed, wtPath));
}

/** lstat 存在返回 stat（含 symlink 元数据）、不存在返回 undefined；lstat 本身出错向上抛（真异常）。 */
export function lstatSyncSafe(path: string): ReturnType<typeof lstatSync> | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * 岛仓检出的 node_modules junction（审查 M7；成败落盘 record，约束 4）：已存在（联接或目录）不动；
 * 主检出无依赖 / 联接失败 → linked=false + 原因留痕（提交时据此注入 SKIP_TESTS=1，批 C 消费）。
 * record 只消费 nodeModulesLinked / junctionNote 两个可选字段（strict JSON 下无值键不写）。
 */
export function linkNodeModules(
	mainClusterRoot: string,
	island: string,
	wtPath: string,
	record: { nodeModulesLinked?: boolean; junctionNote?: string },
	symlinkNodeModules: SymlinkNodeModules,
): void {
	const source = join(mainClusterRoot, island, "node_modules");
	const target = join(wtPath, "node_modules");
	const existing = lstatSyncSafe(target);
	if (existing !== undefined) {
		// 已有联接 → 幂等复用；真目录（非联接）→ 不动、留痕（守卫 ④ 有本地依赖可用，但来源不受控）
		if (existing.isSymbolicLink()) record.nodeModulesLinked = true;
		else {
			record.nodeModulesLinked = false;
			record.junctionNote = "检出处已存在非联接的 node_modules 目录，未建联接";
		}
		return;
	}
	if (!existsSync(source)) {
		record.nodeModulesLinked = false;
		record.junctionNote = `主检出无 node_modules（${source}）`;
		return;
	}
	try {
		symlinkNodeModules(source, target);
		record.nodeModulesLinked = true;
	} catch (error) {
		record.nodeModulesLinked = false;
		record.junctionNote = `联接失败：${describeError(error)}`;
	}
}

/** 路径同一性：resolve 归一分隔符；Windows 追加大小写归一（git 记录与传入路径大小写不保证一致）。 */
export function samePath(a: string, b: string): boolean {
	const norm = (p: string) => resolve(p).split(sep).join("/").replace(/\/+$/, "");
	const na = norm(a);
	const nb = norm(b);
	return na === nb || (process.platform === "win32" && na.toLowerCase() === nb.toLowerCase());
}

/** 失败留痕：stdout + stderr 全文（同 router-commit.ts 的 describeError 口径；批 C 动该文件时收敛为公共 helper）。 */
export function describeError(error: unknown): string {
	if (typeof error === "object" && error !== null) {
		const item = error as { stdout?: unknown; stderr?: unknown; message?: unknown; killed?: unknown };
		const parts = [
			item.stdout && typeof item.stdout === "string" ? item.stdout : "",
			item.stderr && typeof item.stderr === "string" ? item.stderr : "",
			typeof item.message === "string" ? item.message : "",
			item.killed === true ? "（命令超时被终止，按该仓失败处置）" : "",
		];
		const text = parts.filter((part) => part !== "").join("\n");
		if (text !== "") return text;
	}
	return error instanceof Error ? error.message : String(error);
}
