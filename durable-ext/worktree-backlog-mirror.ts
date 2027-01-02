// 主检出 .pi/backlog/ → 检出簇根 .pi/backlog/ 的镜像（change dispatch-worktree-backlog-mirror 任务 2.1，design D2 / D3 /
// D4 / D5）。口径：
// - 实体复制非 junction / symlink（design D2）：pi-backlog 写条目要文件锁（pi-backlog/lib/write-lock.ts），AGENTS.md
//   「挂账条目入库」又要求 backlog 改动 commit 进外层仓——若是指向主检出的 junction，worktree 会话的 backlog_add /
//   backlog_edit 会直接改主检出工作区（写锁串会话、绕过 worktree 隔离），`git worktree remove --force` 还会贯穿联接
//   误删主检出条目（审查 M7 同型事故）；实体副本让检出内条目是 worktree 自己的工作区文件，改了走 commit + push + PR。
// - 只镜像项目层 `{簇根}/.pi/backlog/`（design D3）；全局层 ~/.pi/agent/backlog/ 由 backlog_list 不经 cwd 直接读、天然可见。
// - 成败落盘 record.backlogMirrored / backlogMirrorNote（design D4，与 sdkLinkLinked / sdkLinkNote 同构）：源目录不存在
//   → 无可镜像、不写键；复制抛错 → false + 原因留痕，不向上抛（不阻断建检出与派单）。
// - 复制面可注入（design D5）；缺省 cpSync recursive 覆盖式合并、**不预删** dest——调用方只在 !reusable（本次实际
//   worktree add）门下调用，dest 恒为新鲜检出；`.pi/backlog/` 是已跟踪目录，预删会让 origin 独有条目呈删除 diff，
//   半失败（rmSync 成功、cpSync 抛错）更会抹掉检出内全部已跟踪条目且不重试。
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describeError } from "./worktree-git.ts";
import type { WorktreeRecord } from "./dispatch-record.ts";

/** 缺省复制面：Node fs 单调用、递归、同名文件覆盖（force）、origin 独有条目保留。 */
export function defaultCopyDir(src: string, dest: string): void {
	cpSync(src, dest, { recursive: true, force: true });
}

/**
 * 主检出 `.pi/backlog/` → 检出簇根 `.pi/backlog/`（任务 2.1；行为注释见文件头）。record 只消费
 * backlogMirrored / backlogMirrorNote 两个可选字段（strict JSON 下无值键不写）。触发口径（!reusable）由调用方
 * router-worktree.ts 掌握——复用检出不动既有副本（防 gate 补建入口重入抹掉 owner 未提交的条目改动）。
 */
export function mirrorBacklog(
	mainClusterRoot: string,
	clusterRoot: string,
	record: Pick<WorktreeRecord, "backlogMirrored" | "backlogMirrorNote">,
	copyDir: (src: string, dest: string) => void = defaultCopyDir,
): void {
	const src = join(mainClusterRoot, ".pi", "backlog");
	if (!existsSync(src)) return; // 无可镜像：不是失败，不写键
	try {
		copyDir(src, join(clusterRoot, ".pi", "backlog"));
		record.backlogMirrored = true;
	} catch (error) {
		record.backlogMirrored = false;
		record.backlogMirrorNote = `复制失败：${describeError(error)}`;
	}
}
