// 分派收口时的挂账条目核销与状态补翻（change durable-router-owner-worker 批 O；批 R1 任务 6.10 改造，design D15 ④）。
// 背景：done 回报曾是程序直接收口；批 D §3.4 起 approve 走 PR 门禁（提交 → push → 提 PR → awaiting_merge），
// 收口（分派置 closed + 核销条目）移到 PR 合并后由 router-close-merged.ts 的 maybeCloseMergedDispatch 统一
// 执行——原 approve 后收口实现体 closeApprovedDispatch 已删（批 K 任务 10.2 ①：批 D 后零调用）。
// 本文件保留批 O 的条目核销逻辑（closeDispatchedEntry / describeCloseOutcomes，合并后收口复用）与
// 条目状态补翻接线（readEntryStatus / flipEntryToInProgress / reconcileDispatchRecords / flipAndRecord）。
// 口径：
// - 层级：条目在项目层 / 全局层按存在性判定（与任务书 backlogEntryPaths 同源；两层同名的极端情形两层都核销；
//   两层都不存在时两层各试一次，把「未找到」如实留痕）；
// - 幂等：backlog-engine 的 executeClose 对已 closed 条目返回「已是 closed 态」不重写——先核销后 commit
//   （与 router-gate / router-relay「先投递后 commit」同构）：核销后 commit 前崩溃 → 重放再核销是空操作、commit 重做；
// - 失败不阻断分派收口：条目不存在 / 锁超时 / 异常只留痕（closeNote + runtime.report），分派照常置 closed
//   （把分派卡在 awaiting_gate 会让名额永远占着，比条目暂时留 open 更伤）。
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
// 引擎产物为上游引用唯一通道（readEntries / resolveBacklogDir 由打包脚本同步进导出面）；
// 条目状态形状（三态）本地定义，避免从 pi-backlog .ts 源引类型拽进上游宿主包依赖（TS2307）。
import { executeClose, executeEdit, readEntries, resolveBacklogDir } from "./backlog-engine.js";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import type { PiResult } from "./shared.ts";

/** pi-backlog 条目状态三态（pi-backlog/lib/types.ts EntryStatus 的本地镜像，随引擎同步）。 */
type EntryStatus = "open" | "in_progress" | "closed";

type Scope = "project" | "global";

export type CloseOutcome = {
	readonly scope: Scope;
	readonly ok: boolean;
	/** backlog 引擎的结果文案（已核销 / 已是 closed 态 / 未找到 / 锁超时）或异常信息。 */
	readonly text: string;
};

/** 条目所在的层（按存在性；都不存在时两层都返回——让 executeClose 的「未找到」如实留痕）。 */
export function entryScopes(cwd: string, file: string): Scope[] {
	const scopes: Scope[] = [];
	if (existsSync(join(cwd, ".pi", "backlog", file))) scopes.push("project");
	if (existsSync(join(homedir(), ".pi", "agent", "backlog", file))) scopes.push("global");
	return scopes.length > 0 ? scopes : ["project", "global"];
}

/** 逐层跑一次引擎操作并收结果（不抛；失败以 ok=false 返回——close 核销与 flip 翻转共用）。 */
function runPerScope(cwd: string, file: string, run: (scope: Scope) => PiResult): CloseOutcome[] {
	return entryScopes(cwd, file).map((scope) => {
		try {
			const result = run(scope);
			const item = result.content.find((candidate) => candidate.type === "text");
			const text = item !== undefined && typeof item.text === "string" ? item.text : "";
			return { scope, ok: result.isError !== true, text };
		} catch (error) {
			return { scope, ok: false, text: error instanceof Error ? error.message : String(error) };
		}
	});
}

/** 核销一条条目（所在各层分别执行；不抛错——失败以 ok=false 返回）。 */
export function closeDispatchedEntry(cwd: string, file: string): CloseOutcome[] {
	return runPerScope(cwd, file, (scope) => executeClose({ fileName: file, scope }, cwd) as PiResult);
}

/**
 * 读取一条条目的当前状态（任务 6.17，design D16 ⑤；两级按存在性取先命中一层，与 entryScopes 同序；
 * 读不到 → undefined）。解析路径与 collectInProgressFiles 同源（readEntries），供对账判定「仍 open」。
 */
export function readEntryStatus(cwd: string, file: string): EntryStatus | undefined {
	for (const scope of ["project", "global"] as const) {
		const dir = resolveBacklogDir(scope, cwd);
		// 断言收窄：引擎与 list 同源解析，status 值域三态（EntryStatus 本地镜像）；JS 产物类型面已擦除
		const entry = readEntries(dir).entries.find(
			(raw) => (raw as { fileName: string }).fileName === file,
		) as { fileName: string; status: EntryStatus } | undefined;
		if (entry !== undefined) return entry.status;
	}
	return undefined;
}

/**
 * 条目状态翻 in_progress（任务 6.17，design D16 ⑤）：两层各试一次（同 entryScopes 存在性判定；
 * 引擎同态幂等回执、closed 拒绝、不存在「未找到」，均不抛）。返回 flipNote 留痕文案。
 */
export function flipEntryToInProgress(cwd: string, file: string): string {
	const outcomes = runPerScope(cwd, file, (scope) => executeEdit({ fileName: file, scope, status: "in_progress" }, cwd) as PiResult);
	return outcomes
		.map((outcome) => `${outcome.scope === "project" ? "项目" : "全局"}层：${outcome.ok ? "已翻 in_progress" : `翻 in_progress 失败——${firstLine(outcome.text)}`}`)
		.join("；") || "未执行";
}

/**
 * dispatch 相位开头的对账补翻（任务 6.17，design D16 ⑤，幂等）：非 closed 分派对应条目仍 open →
 * 翻 in_progress（覆盖「台账已记而翻转未落」的崩溃窗口）。返回 <file → flipNote>（无需翻不出现）。
 */
export function reconcileDispatchEntries(cwd: string, files: readonly string[]): Map<string, string> {
	const notes = new Map<string, string>();
	for (const file of files) {
		if (readEntryStatus(cwd, file) !== "open") continue;
		notes.set(file, flipEntryToInProgress(cwd, file));
	}
	return notes;
}

/**
 * 对账接线（dispatch 相位开头）：同步补翻后把留痕写回台账 flipNote（同一 durable commit；
 * strict JSON 只写有值键）。无补翻时不 commit。
 */
export async function reconcileDispatchRecords(runtime: LoopRuntime, cwd: string, ctx: Context): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const files = Object.entries(doc?.dispatches ?? {})
		.filter(([, record]) => record.status !== "closed")
		.map(([file]) => file);
	if (files.length === 0) return;
	const notes = reconcileDispatchEntries(cwd, files);
	if (notes.size === 0) return;
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			for (const [file, note] of notes) {
				const record = d.dispatches[file];
				if (record !== undefined && record.status !== "closed") record.flipNote = note;
			}
			return undefined;
		},
		ctx,
	);
}

/**
 * 派单即翻接线（任务 6.17，design D16 ⑤；dispatch commit 落定后）：对本轮新建分派 executeEdit
 * status=in_progress（先记台账后写盘，与 D8 同向），结果同一 commit 写回 flipNote；失败只留痕。
 */
export async function flipAndRecord(runtime: LoopRuntime, cwd: string, files: readonly string[], ctx: Context): Promise<void> {
	if (files.length === 0) return;
	const notes = new Map<string, string>();
	for (const file of files) notes.set(file, flipEntryToInProgress(cwd, file));
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			for (const [file, note] of notes) {
				const record = d.dispatches[file];
				if (record !== undefined) record.flipNote = note;
			}
			return undefined;
		},
		ctx,
	);
}

/** 留痕文案：每层一句（只取引擎文案首行，路径 / 后续说明不进 note）。导出供 router-close-merged.ts
 * （批 G 6.1 合并后收口）复用同一 closeNote 文案形态，不复制第二份。 */
export function describeCloseOutcomes(list: readonly CloseOutcome[]): string {
	return (
		list
			.map((outcome) => `${outcome.scope === "project" ? "项目" : "全局"}层：${outcome.ok ? "已核销" : "核销失败"}——${firstLine(outcome.text)}`)
			.join("；") || "未执行"
	);
}

function firstLine(text: string): string {
	return text.split("\n")[0] ?? "";
}
