// node_modules junction 建立与断链（change durable-router-pr-gate 批 B 任务 2.1 / 2.2，审查 M7；批 C 从
// worktree-git.ts 拆出——shepherd 200 行阈值）。口径：
// - 岛仓检出建 junction 复用主检出依赖（守卫 ④ vitest 段需要）；已存在（联接或目录）不动；
// - 主检出无依赖 / 联接失败 → linked=false + 原因留痕（提交时据此注入 SKIP_TESTS=1，任务 3.1 消费）；
// - 断链只对联接本身（rmSync recursive 对 junction 走 reparse point 分支只摘联接不穿透目标；
//   无 recursive 会因 junction 归目录类抛 ERR_FS_EISDIR——2026-12-31 探针实挫）。
import { existsSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describeError } from "./worktree-git.ts";
import type { SymlinkNodeModules, UnlinkNodeModules } from "./worktree-types.ts";

export function defaultSymlinkNodeModules(target: string, path: string): void {
	symlinkSync(target, path, "junction");
}

/** 缺省断链面：rmSync 带 recursive（见文件头探针注记）。 */
export function defaultUnlinkNodeModules(path: string): void {
	rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
