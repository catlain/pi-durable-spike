// dispatch / gate 相位的 worktree 接线（change durable-router-pr-gate 任务 2.3 / 2.5，design D2 / D3 / D4 / D11）。
// 落位口径（design D11 + Design Note §7「commit 回调内禁 api 调用 / IO 不可重放」）：worktree 建立（git IO +
// 超时）在 durable commit 之外先行完成，DispatchRecord.worktrees 随分派记录在同一 commit 写入；commit 前崩溃
// → 下一轮按批 A 复用判据幂等（已建成仓跳过）；建失败 → 不建 owner、留痕、本轮不投任务书。
// 安全隔离（任务书硬约束）：建立面经 DispatchWorktreeBuilder 注入点——生产 = 批 A createDispatchWorktrees
// （真实路径 + 真 git）；测试夹具默认注入假实现（记录调用、返回夹具记录、不落盘，绝不触碰真实仓）。
// 簇级 vitest 基座 fileParallelism: false（串行），模块级注入点无并发竞态；每个用例经夹具 open 覆盖注入。
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ReportSink } from "./dispatch-brief.ts";
import type { DispatchRecord, WorktreeRecord } from "./dispatch-record.ts";
import { dispatchClusterRoot, WORKBENCH_MANIFEST_PATH } from "./paths.ts";
import { activeDispatchCount } from "./router-doc.ts";
import { createDispatchWorktrees } from "./router-worktree.ts";
import type { ToDispatchEntry } from "./scan-contract.ts";
import { backlogEntryPaths } from "./scan-input.ts";
import { defaultReadManifest, readIslands } from "./worktree-git.ts";
import type { CreateWorktreesResult } from "./worktree-types.ts";

/** dispatch-id（design D2）：backlog 文件 basename 去 .md 后缀（如 `20261231-183130-41.md` → `20261231-183130-41`）。 */
export function dispatchIdOf(file: string): string {
	return file.replace(/\.md$/, "");
}

/** per-dispatch 检出簇根（任务 2.3，design D4：owner cwd 指向它，簇内相对路径与主检出口径逐字一致）。 */
export function dispatchOwnerCwd(file: string): string {
	return dispatchClusterRoot(dispatchIdOf(file));
}

/** worktree 建立面（dispatch 相位 / gate 补建兜底共用；测试注入假实现，安全隔离硬约束）。 */
export type DispatchWorktreeBuilder = (dispatchId: string, entryText: string) => Promise<CreateWorktreesResult>;

const realBuilder: DispatchWorktreeBuilder = (dispatchId, entryText) => createDispatchWorktrees(dispatchId, entryText);

let builder: DispatchWorktreeBuilder = realBuilder;

/**
 * 测试注入建立面（夹具假实现形态见 tests/support/worktree-testkit.ts fakeDispatchWorktreeBuilder）；
 * 传 undefined 恢复生产实现。生产代码不得调用——接线在模块加载时已是真实面。
 */
export function setDispatchWorktreeBuilder(next: DispatchWorktreeBuilder | undefined): void {
	builder = next ?? realBuilder;
}

/** 读条目全文（岛名命中面，design D3：标题 / 到哪了 / 涉及 / 边界全文做字面匹配）；两层候选逐个试，读不到 = ""。 */
function readEntryText(cwd: string, file: string): string {
	for (const path of backlogEntryPaths(cwd, file)) {
		try {
			return readFileSync(path, "utf-8");
		} catch {
			// 两层候选（项目层 / 全局层）逐个试；都不存在 = 空文本（外层仓总建、无岛命中）
		}
	}
	return "";
}

/**
 * commit 前的建立面（任务 2.3）：算将新建清单（无活跃分派 + 名额内，按 to_dispatch 队首序，与 commit 内
 * 取用逻辑同构——router 任务单实例串行，两处盘面一致）→ 逐条建 worktree（git IO + 超时，禁入 commit 回调）。
 * 建失败不抛：console.error + report 留痕，结果随 map 返回——commit 内对 !ok 条目不建 owner、不投任务书，
 * 下一轮重试（复用判据幂等）。返回 Map<file, 建立结果>（只含将新建分派的条目）。
 */
export async function prepareDispatchWorktrees(
	candidates: readonly ToDispatchEntry[],
	dispatches: Readonly<Record<string, DispatchRecord>>,
	maxActive: number,
	cwd: string,
	report: ReportSink,
): Promise<Map<string, CreateWorktreesResult>> {
	const active = activeDispatchCount(dispatches);
	const slots = maxActive - active;
	const results = new Map<string, CreateWorktreesResult>();
	if (slots <= 0) return results;
	for (const candidate of candidates) {
		if (results.size >= slots) break;
		const existing = dispatches[candidate.file];
		if (existing !== undefined && existing.status !== "closed") continue;
		const result = await builder(dispatchIdOf(candidate.file), readEntryText(cwd, candidate.file));
		results.set(candidate.file, result);
		if (!result.ok) {
			console.error(
				`[router] 条目 ${candidate.file} 建 worktree 检出失败，本轮不建 owner、不投任务书（下一轮重试，已建成仓经复用判据跳过）：\n${result.text}`,
			);
			report.report(new Error(`条目 ${candidate.file} 建 worktree 检出失败，本轮不建 owner、不投任务书（下一轮重试）`));
		}
	}
	return results;
}

/** 该分派是否已有岛仓检出（gate 补建判缺；WorktreeRecord.repoRoot 主检出侧 basename = 岛目录名）。 */
function hasIslandWorktree(record: DispatchRecord, island: string): boolean {
	return (record.worktrees ?? []).some((wt) => basename(wt.repoRoot) === island);
}

/** 检出记录合并去重（按检出 path；既有在前，新增补后——收口清理消费全集，design D11 先岛仓后外层仓排序在 removeDispatchWorktrees）。 */
function mergeWorktrees(existing: readonly WorktreeRecord[] | undefined, added: readonly WorktreeRecord[]): WorktreeRecord[] {
	const seen = new Set((existing ?? []).map((wt) => wt.path));
	return [...(existing ?? []), ...added.filter((wt) => !seen.has(wt.path))];
}

/**
 * gate 相位的补建兜底（任务 2.5，design D3）：提交请示输入前对请示文本（summary / question）做 manifest
 * 岛名字面扫描——命中的岛仓缺检出即补建（外层仓总建，复用判据跳过已有），请示输入附「已补建检出：<仓>」。
 * 未命中 / 无缺 → 不动作（{}）；补建失败 → console.error 留痕、请示照常提交（裁决不依赖 worktree，漏建由
 * 下一轮兜底重试，不阻断裁决流程）；返回值由调用方落盘（worktrees 随请示轮次 commit 写回，收口清理消费）。
 */
export async function ensureGateWorktrees(
	file: string,
	record: DispatchRecord,
	report: ReportSink,
): Promise<{ readonly note?: string; readonly worktrees?: WorktreeRecord[] }> {
	const text = `${record.gate?.summary ?? ""}\n${record.gate?.question ?? ""}`;
	const islands = readIslands(defaultReadManifest, WORKBENCH_MANIFEST_PATH);
	if (typeof islands === "string") {
		console.error(`[router] 条目 ${file} gate 补建兜底跳过：${islands}`);
		return {};
	}
	const missing = islands.filter((island) => text.includes(island) && !hasIslandWorktree(record, island));
	if (missing.length === 0) return {};
	const result = await builder(dispatchIdOf(file), text);
	if (!result.ok) {
		console.error(`[router] 条目 ${file} gate 补建检出失败（请示照常提交，漏建由下一轮兜底重试）：\n${result.text}`);
		report.report(new Error(`条目 ${file} gate 补建检出失败，请示照常提交（漏建由下一轮兜底重试）`));
		return {};
	}
	const merged = mergeWorktrees(record.worktrees, result.worktrees);
	const built = missing.filter((island) => merged.some((wt) => basename(wt.repoRoot) === island));
	return { note: built.length > 0 ? `已补建检出：${built.join("、")}` : undefined, worktrees: merged };
}
