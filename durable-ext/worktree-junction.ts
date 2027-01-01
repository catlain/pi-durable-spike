// node_modules junction 建立与断链（change durable-router-pr-gate 批 B 任务 2.1 / 2.2，审查 M7；批 C 从
// worktree-git.ts 拆出——shepherd 200 行阈值）。口径：
// - 岛仓检出建 junction 复用主检出依赖（守卫 ④ vitest 段需要）；已存在（联接或目录）不动；
// - 主检出无依赖 / 联接失败 → linked=false + 原因留痕（提交时据此注入 SKIP_TESTS=1，任务 3.1 消费）；
// - 断链只对联接本身（rmSync recursive 对 junction 走 reparse point 分支只摘联接不穿透目标；
//   无 recursive 会因 junction 归目录类抛 ERR_FS_EISDIR——2026-12-31 探针实挫）。
// change worktree-cluster-sdk-link 任务 1.3：簇根 `_sdk-link`（检出簇根 → 宿主全局 SDK 的 junction）建 / 断
// 与上同形口径（linkSdkLink / unlinkSdkLink），不引入 scripts/sdk-link.mjs 的双校验 / 安全换入 / `.bak-` 残留
// 整套（design D1：那是裙根单条链接的长期治理机制，per-dispatch 检出是一建一拆的短生命期实体）。
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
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

/**
 * 簇根 `_sdk-link` 的建链（change worktree-cluster-sdk-link 任务 1.3，design D1 / D2 / D6）：把主检出簇根
 * `_sdk-link` 的**既有目标**在检出簇根复刻一份 junction（不重新探测宿主——不跑 `npm root -g`，ADR-0086 把
 * 宿主探测收敛在 scripts/sdk-link.mjs；主检出那条链接就是该探测的产物、是唯一事实源）。
 * `mainSdkLink` = 主检出簇根的 `_sdk-link` 路径，`wtSdkLink` = 检出簇根的 `_sdk-link` 路径。
 * record 只消费 `sdkLinkLinked` / `sdkLinkNote` 两个可选字段（**结构子集形参**，与 linkNodeModules 的
 * `{ nodeModulesLinked?, junctionNote? }` 并列不共用；strict JSON 下无值键不写）。
 * 口径同 linkNodeModules：已有联接 → 幂等复用、已有非联接实体 → 留痕不动、目标不可得 → 留痕不建、
 * 建链 throw → 留痕不抛。
 */
export function linkSdkLink(
	mainSdkLink: string,
	wtSdkLink: string,
	record: { sdkLinkLinked?: boolean; sdkLinkNote?: string },
	symlinkNodeModules: SymlinkNodeModules,
): void {
	const existing = lstatSyncSafe(wtSdkLink);
	if (existing !== undefined) {
		// 已有联接 → 幂等复用；非联接实体（目录 / 文件）→ 不动、留痕
		if (existing.isSymbolicLink()) record.sdkLinkLinked = true;
		else {
			record.sdkLinkLinked = false;
			record.sdkLinkNote = `检出处已存在非联接的 _sdk-link 实体，未建联接（${wtSdkLink}）`;
		}
		return;
	}
	const source = lstatSyncSafe(mainSdkLink);
	if (source === undefined) {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `主检出簇根无 _sdk-link（${mainSdkLink}）`;
		return;
	}
	if (!source.isSymbolicLink()) {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `主检出簇根 _sdk-link 不是联接（${mainSdkLink}）`;
		return;
	}
	let target: string;
	try {
		target = readlinkSync(mainSdkLink);
	} catch (error) {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `读取主检出簇根 _sdk-link 目标失败：${describeError(error)}`;
		return;
	}
	// 目标绝对值校验（design D2）：只认绝对路径；非绝对（历史形态 / 手工 ln -s 的相对 target）→ 按目标不可得
	// 处理，**不自行 resolve 补齐**——相对 target 的解析基准是另一个目录，自行 resolve 是猜
	if (!isAbsolute(target)) {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `主检出簇根 _sdk-link 目标非绝对路径（${target}），未建联接`;
		return;
	}
	try {
		symlinkNodeModules(target, wtSdkLink);
		record.sdkLinkLinked = true;
	} catch (error) {
		record.sdkLinkLinked = false;
		record.sdkLinkNote = `联接失败：${describeError(error)}`;
	}
}

/**
 * 簇根 `_sdk-link` 的一次落定（change worktree-cluster-sdk-link 任务 2.5，design D5 + 批 2 补正）：
 * 簇根目录先 `mkdirSync(recursive: true)` 兜底，再调 linkSdkLink。
 * 为何要 mkdir：簇根目录（`<outerPath>/git/github.com/catlain/`）传统上由外层仓检出提供（岛仓检出是该目录的
 * 子目录）—— 但 `git worktree add` 只建出 worktree 根，只建外层仓（条目未命中岛名）/ 外层仓未跟踪该目录时
 * 簇根目录并不存在 → symlinkSync 抛 ENOENT、落成「建链失败」留痕（sdkLinkLinked=false）。故此处兜底，不依赖
 * 「外层仓恰好自带簇根目录」这一偶然前提（主会话裁定，批 2 补正；不改变 spec 语义：建链失败仍留痕不抛）。
 * mkdir 本身失败（极罕见）**直接上抛**：它在 createDispatchWorktrees 的 try 内 → 走既有「仓建检出失败」回
 * `ok:false` 路径；这属于检出建不起来，不属于 `_sdk-link` 的「环境缺口留痕不抛」语义（那条只管链接目标
 * 不可得 / 建链失败）。
 */
export function ensureClusterRootSdkLink(
	mainClusterRoot: string,
	wtClusterRoot: string,
	record: { sdkLinkLinked?: boolean; sdkLinkNote?: string },
	symlinkNodeModules: SymlinkNodeModules,
): void {
	mkdirSync(wtClusterRoot, { recursive: true });
	linkSdkLink(join(mainClusterRoot, "_sdk-link"), join(wtClusterRoot, "_sdk-link"), record, symlinkNodeModules);
}

/**
 * 簇根 `_sdk-link` 的断链（change worktree-cluster-sdk-link 任务 1.3，design D5）：只摘联接本身、不穿透目标
 * （口径同 defaultUnlinkNodeModules：rmSync recursive 对 junction 走 reparse point 分支）。
 * 不存在即跳过（幂等）；不是联接（检出内真目录 / 文件）同样跳过——实体不是本 helper 建的，不替它作主。
 * **与 removeDispatchWorktrees 的三步不同**：先 lstat 判联接在这里就做完（返回即无操作），调用方无需
 * 再判一次；断开动作本身抛错时**不抑**——向上抛给调用方自行留痕 + 跳过该仓 remove（design D4）。
 */
export function unlinkSdkLink(wtSdkLink: string, unlinkNodeModules: UnlinkNodeModules): void {
	const existing = lstatSyncSafe(wtSdkLink);
	if (existing === undefined || !existing.isSymbolicLink()) return;
	unlinkNodeModules(wtSdkLink);
}
