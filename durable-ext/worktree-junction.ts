// node_modules junction 建立与断链（change durable-router-pr-gate 批 B 任务 2.1 / 2.2，审查 M7；批 C 从
// worktree-git.ts 拆出——shepherd 200 行阈值）。口径：
// - 岛仓检出建 junction 复用主检出依赖（守卫 ④ vitest 段需要）；已存在（联接或目录）不动；
// - 主检出无依赖 / 联接失败 → linked=false + 原因留痕（提交时据此注入 SKIP_TESTS=1，任务 3.1 消费）；
// - 断链只对联接本身（rmSync recursive 对 junction 走 reparse point 分支只摘联接不穿透目标；
//   无 recursive 会因 junction 归目录类抛 ERR_FS_EISDIR——2026-12-31 探针实挫）。
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describeError } from "./worktree-git.ts";
import type { SymlinkNodeModules, SymlinkSdkLink, UnlinkNodeModules } from "./worktree-types.ts";

export function defaultSymlinkNodeModules(target: string, path: string): void {
	symlinkSync(target, path, "junction");
}

/** 缺省断链面：rmSync 带 recursive（见文件头探针注记）。 */
export function defaultUnlinkNodeModules(path: string): void {
	rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** _sdk-link junction 缺省建立面：symlinkSync junction，与 defaultSymlinkNodeModules 同构（调用时执行、无加载时副作用）。
 *  不经 scripts/sdk-link.mjs：其顶层 `process.exitCode = main()` 无 import 守卫，静态 import 即执行治理流程
 *  （在解析出的簇根建链——模块加载时 IO 副作用，污染测试隔离；基座 vitest.config.base.ts 头注释同判）。
 *  幂等 / 真目录不动 / 失败留痕纪律在 linkSdkLink helper 全套已备（缺位场景无旧入口可换入，ensureSdkLink
 *  的换入增量在此到不了）；目标有效性由主检出侧 setup-typecheck 双校验保障，检出侧复用同一 realpath 目标。 */
export function defaultSymlinkSdkLink(target: string, path: string): void {
	symlinkSync(target, path, "junction");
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
 * 岛仓检出的 node_modules junction（审查 M7；成败落盘 record，约束 4）：record 只消费
 * nodeModulesLinked / junctionNote 两个可选字段（strict JSON 下无值键不写）。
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

/**
 * 检出簇根的 _sdk-link junction（任务 2.2，design D10）：外层仓检出后建联接——门禁 typecheck
 * （spike tsconfig paths `../_sdk-link/...`）与契约测试（expand-command / pi-context 按 import.meta.url
 * 相对解析 `../../_sdk-link/...`）依赖。目标派生自主检出 _sdk-link 真实指向（realpath = npm 全局 SDK 真身）；
 * 已存在联接 → 幂等复用；真目录 → 不动留痕；主检出无 _sdk-link → 留痕不建；建失败 → 留痕不阻断
 * （成败落 record.sdkLinkLinked / sdkLinkNote，strict JSON 下无值键不写；junction 在 worktree 内，
 * 随 worktree remove 自然消解——不另加断链步骤）。
 */
export function linkSdkLink(
	mainClusterRoot: string,
	clusterRoot: string,
	record: { sdkLinkLinked?: boolean; sdkLinkNote?: string },
	symlinkSdkLink: SymlinkSdkLink,
): void {
	const target = join(clusterRoot, "_sdk-link");
	const existing = lstatSyncSafe(target);
	if (existing !== undefined) {
		if (existing.isSymbolicLink()) record.sdkLinkLinked = true;
		else {
			record.sdkLinkLinked = false;
			record.sdkLinkNote = "检出处已存在非联接的 _sdk-link 目录，未建联接";
		}
		return;
	}
	const source = join(mainClusterRoot, "_sdk-link");
	let sdkTarget: string;
	try {
		sdkTarget = realpathSync(source);
	} catch {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `主检出无 _sdk-link（${source}），无法派生联接目标`;
		return;
	}
	try {
		mkdirSync(join(target, ".."), { recursive: true }); // 检出簇根目录（真实外层仓树内天然存在，幂等兑底）
		symlinkSdkLink(sdkTarget, target);
		record.sdkLinkLinked = true;
	} catch (error) {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `联接失败：${describeError(error)}`;
	}
}
