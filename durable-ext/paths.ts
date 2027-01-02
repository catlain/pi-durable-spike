// 工作区根（change durable-router-owner-worker tasks 6.15，run5 缺口修复）：durable 会话的工作目录 = 簇根，
// 而不是进程启动目录（pi-durable-spike/）。会话 cwd 决定：默认 scope 的挂账层（{cwd}/.pi/backlog/）、
// L2 记忆层（{cwd}/.pi/memory/）、项目 AGENTS.md / 技能 / 命令模板（.pi/skills、.pi/prompts）、bash 的工作目录。
// run5 实证：router 会话以 spike 目录为 cwd，backlog_add 默认 scope 把条目写进 pi-durable-spike/.pi/backlog/，
// 扫描输入读的是「全局层 + 簇根项目层」，这条它自己下一轮也扫不到。
// 本文件是唯一来源：workbench.ts 的执行环境目录与需要簇根的模块都从这里取（本文件在
// <簇根>/pi-durable-spike/durable-ext/ 下，上跳两级）。
// change durable-router-pr-gate 任务 1.1：新增 worktree 派生面（design D2）——per-dispatch 检出根与
// 仓短名约定。全部是纯路径派生（无 IO），测试注入临时目录即可，不碰真实仓。
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** 群岛簇主场（catlain/）——durable 会话的工作区。 */
export const CLUSTER_ROOT = resolve(here, "..", "..");

/** 簇根所属主仓根（外层仓主检出，~/.pi/agent；design D2 的 {{mainWorktree}}）：簇根上跳三级（catlain → github.com → git → agent）。 */
export const MAIN_REPO_ROOT = resolve(CLUSTER_ROOT, "..", "..", "..");

/**
 * 簇根相对主仓根的路径段（change durable-pr-review-gate 任务 3.2，design D5）：`git/github.com/catlain`
 * ——自 CLUSTER_ROOT 对 MAIN_REPO_ROOT 纯派生（relative() 零 IO，与 CLUSTER_ROOT 同风格），分隔符统一
 * POSIX 斜杠。消费面：外层仓 PR 的 files（仓根相对路径）剥该前缀得簇根相对路径（门禁口径）；外层仓
 * 检出内同构定位簇根（resolve(wtPath, …本段)）。
 */
export const CLUSTER_REL_SEG = relative(MAIN_REPO_ROOT, CLUSTER_ROOT)
	.split(/[\\/]+/)
	.join("/");

/**
 * worktree 检出总根（任务 1.1，design D2）：`~/.pi/agent.worktrees`——沿用 zenobius
 * @zenobius/pi-worktrees 先例 `{{mainWorktree}}.worktrees`（~/.pi/agent → ~/.pi/agent.worktrees）。
 * 必须在主检出之外（worktree 不能嵌套在另一工作树内），也不碰外层仓 /git/ 白名单与忽略规则。
 */
export const WORKTREE_ROOT = `${MAIN_REPO_ROOT}.worktrees`;

/** per-dispatch 检出根（任务 1.1，design D2）：`<WORKTREE_ROOT>/workbench-<dispatch-id>/`，外层仓检出。 */
export function dispatchWorktreeRoot(dispatchId: string): string {
	return resolve(WORKTREE_ROOT, `workbench-${dispatchId}`);
}

/**
 * per-dispatch 检出根下的簇根子目录（任务 1.1，design D2）：`<根>/git/github.com/catlain/`——与主检出
 * CLUSTER_ROOT 的相对位置一致（外层仓相对主仓根 = git/github.com/catlain）。owner cwd 指向它，
 * 簇内相对路径（openspec/…、docs/…、.pi/backlog/…）与主检出簇根口径逐字一致。
 */
export function dispatchClusterRoot(dispatchId: string): string {
	return resolve(dispatchWorktreeRoot(dispatchId), "git", "github.com", "catlain");
}

/** 外层仓的仓短名（分支 slug 用，design D2）：`agent`。 */
export const OUTER_REPO_SLUG = "agent";

/**
 * workbench HTTP 端点单源（批 K 任务 10.2 ③，smell W7 清偿）：端口数值与 origin 字符串都在这里，
 * workbench.ts 的 listen 与 router-pr-body.ts 的 PR 正文 curl 提示共用；改端口只动本文件。
 */
export const WORKBENCH_HTTP_PORT = 4173;
export const WORKBENCH_HTTP_ORIGIN = `http://127.0.0.1:${WORKBENCH_HTTP_PORT}`;

/**
 * bootstrap manifest 单源位置（批 B 实证：文件在簇根 scripts/bootstrap/ 下——簇级共享资产由外层仓白名单
 * 跟踪在 git/github.com/catlain/scripts/，~/.pi/agent 主检出根下无 scripts/bootstrap/）。
 * 岛名清单（design D3 字面命中面）与 protectedBranch（约束 6 回退面）都读它。
 */
export const WORKBENCH_MANIFEST_PATH = join(CLUSTER_ROOT, "scripts", "bootstrap", "manifest.json");

/**
 * durable 持久数据目录（change durable-pr-review-gate 任务 2.1，design D7）：`~/.pi/durable`——workbench DB
 * （workbench.ts）与审查报告子目录 pr-reviews/（任务 4.2）的路径单源；与 CLUSTER_ROOT 同风格纯派生零 IO。
 */
export const DURABLE_DATA_DIR = join(homedir(), ".pi", "durable");

/**
 * 仓短名（任务 1.1，design D2 分支名 slug）：外层仓 = `agent`；岛仓 = 岛目录名。
 * 分支名只需仓内唯一，仓短名让同一条目跨仓的多分支互不碰撞、且在 PR 列表里一眼看出对应条目与仓。
 */
export function repoSlug(dispatchId: string, repoRoot: string): string {
	const resolved = resolve(repoRoot);
	if (resolved === dispatchWorktreeRoot(dispatchId)) return OUTER_REPO_SLUG;
	return basename(resolved);
}
