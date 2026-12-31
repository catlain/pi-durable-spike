// 扫描事实清单组装与输出契约（change durable-router-owner-worker §3：任务 3.2 / 3.3 / 3.9）。
// 设计依据 design.md D3：程序侧只提供确定性事实——两级 backlog open 条目文本
// （复用 backlog-engine.js 的 executeList 输出，scope=all，ADR-0115 查池口径）+
// 活跃 openspec change 清单（openspec/changes/ 下非 archive/ 目录名，任务 3.8 起逐项附
// 最近改动时间 / 空目录标注与当前时刻行，采集与渲染在 scan-changes.ts，design D12）+ 剩余派单名额；
// 「条目 ↔ change 对应」「有没有人在做」「派哪条」等语义判断归 router 会话模型（判断口径在
// ROUTER_INSTRUCTIONS，design D12）。router 回答的契约与解析在 scan-contract.ts（本文件只管
// 「给 router 看什么」+ 扫描输出契约；解析从 scan-input.ts 拆出，shepherd 200 行阈值）。
// closed 条目与归档 change 由读取口径天然排除（spec「closed 条目不进候选」「归档 change 不计入活跃清单」）。
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// 值从引擎产物取（运行时 + 类型都走 allowJs 对 bundle 的读取；产物头部 banner 见 bundle-engines.mjs）。
// 条目状态形状（三态）本地定义：避免从 pi-backlog .ts 源引类型把上游的宿主包依赖拽进 tsc 解析面。
import { executeList, readEntries, resolveBacklogDir } from "./backlog-engine.js";
import { formatChangeActivityLine, formatLocalTime, listActiveChangesWithActivity } from "./scan-changes.ts";

/** pi-backlog 条目状态三态（pi-backlog/lib/types.ts EntryStatus 的本地镜像，随引擎同步）。 */
type EntryStatus = "open" | "in_progress" | "closed";

/** 两级 backlog open 条目：executeList({ scope: "all", status: "open" }) 的输出文本与条数。 */
export function listOpenBacklog(cwd: string): { text: string; total: number } {
	const result = executeList({ scope: "all", status: "open" }, cwd);
	const first = result.content[0];
	const text = first?.type === "text" ? first.text : "";
	const details = result.details as { total?: number } | undefined;
	return { text, total: details?.total ?? 0 };
}

/**
 * 本轮 in_progress 条目文件集（任务 6.17，design D16 ④）：两级 backlog 结构化读取（readEntries 与
 * list 文本同一解析路径），取 status === "in_progress" 的 fileName。dispatch 相位的守卫口径：
 * 在途条目不派（已有人承接），与扫描清单的 [进行中] 标注同一语义、程序侧确定性读法。
 */
export function collectInProgressFiles(cwd: string): Set<string> {
	const files = new Set<string>();
	for (const dir of [resolveBacklogDir("project", cwd), resolveBacklogDir("global", cwd)]) {
		// 断言收窄：引擎与 list 同源解析，status 值域三态（EntryStatus 本地镜像）；JS 产物类型面已擦除
		for (const raw of readEntries(dir).entries) {
			const entry = raw as { fileName: string; status: EntryStatus };
			if (entry.status === "in_progress") files.add(entry.fileName);
		}
	}
	return files;
}

/**
 * 四分类 + 派单选择的提交说明（批 T 任务 6.18，design D17：原「输出契约——回答末尾 JSON 围栏块」
 * 改为「提交说明——经 submit_scan_result 工具提交」；参数含义与分类口径段原文保留，只换载体与
 * 重提规则）。工具内按标准逐条校验（validateScanSubmission，scan-contract.ts），被拒不等于失败：
 * 改完重提直到返回成功；未成功提交 = 本轮无结论、不派单。判定方法不在说明（每轮重复注入）——
 * 在会话 instructions（ROUTER_INSTRUCTIONS，design D12）。
 */
export const CLASSIFICATION_CONTRACT = `
## 提交方式（必须遵守）
完成逐条判断后，调用 submit_scan_result 工具提交本轮结论，参数字段如下：
{
	"round": <本轮轮次（输入标题「第 N 轮扫描」的 N）>,
	"classifications": [
		{ "file": "<backlog 文件名，照抄条目标识>", "category": "resolved" | "has_change" | "in_flight" | "needs_dispatch", "change": "<仅 has_change 时：对应 change 名>", "note": "<一句话判定理由>" }
	],
	"to_dispatch": [
		{ "file": "<backlog 文件名>", "reason": "<一句话：为什么它该派、为什么排在这个位置>", "route": "quick_fix" | "change", "triage_reason": "<一句话：为什么这样分诊>" }
	]
}
分类口径：resolved = 已解决或不再适用；has_change = 已有开启的 openspec change 对应（在 change 字段写名）；in_flight = 无 change 对应但有迹象已有人在推进（不派）；needs_dispatch = 未解决、无 change 对应且无人在做（将派 owner）。to_dispatch：把本轮全部 needs_dispatch 条目按「最该派 → 最不该派」排列，一条不漏，每项写 reason——派哪条、先派哪条由你判断（见会话 instructions「怎么挑最该派的」），程序只按剩余名额从队首取用、不另行排序；route 是你对每条的分诊（快速修复 quick_fix / 变更 change，判据见会话 instructions「分诊：快速修复还是变更」；拿不准按 change），triage_reason 写分诊理由，route 与理由必填（缺失整份提交会被拒绝）。本轮没有 needs_dispatch 条目时 to_dispatch 输出空数组。程序逐条校验并返回结果：被拒绝时返回具体问题清单，逐条修正后重新调用 submit_scan_result（同轮可多次重提），直到返回成功为止；未成功提交 = 本轮无结论、不派单。判定方法见会话 instructions。只输出 open 条目的结论，每条一行记录，不要遗漏。`;

/**
 * 本轮扫描清单文件集（批 T 任务 6.18，design D17）：两级 backlog 结构化读取（readEntries 与 list
 * 文本同一解析路径），取 status !== "closed" 的 fileName（open 与 in_progress 都在清单里；in_progress
 * 条目按提交规则须归 in_flight 且不得进 to_dispatch）。submit_scan_result 的校验上下文用。
 */
export function collectScanFiles(cwd: string): Set<string> {
	const files = new Set<string>();
	for (const dir of [resolveBacklogDir("project", cwd), resolveBacklogDir("global", cwd)]) {
		// 断言收窄：引擎与 list 同源解析，status 值域三态（EntryStatus 本地镜像）；JS 产物类型面已擦除
		for (const raw of readEntries(dir).entries) {
			const entry = raw as { fileName: string; status: EntryStatus };
			if (entry.status !== "closed") files.add(entry.fileName);
		}
	}
	return files;
}

/** 剩余派单名额行（scan phase 按状态 doc 的活跃分派数算出后注入；design D11：契约须告知剩余名额）。 */
export function dispatchSlotsLine(freeSlots: number): string {
	const hint =
		freeSlots <= 0 ? "（名额为 0：程序本轮不派单；仍须给出完整 to_dispatch，收口后由你在后续轮次重新选择）" : "";
	return `本轮剩余派单名额：${Math.max(freeSlots, 0)}${hint}`;
}

/**
 * 一轮扫描输入文本（任务 3.2 + 3.3 / 3.9 输出契约）：给 router 会话模型读的确定性事实清单。
 * options.changesDir 缺省 = `{cwd}/openspec/changes`；测试可注入临时目录构造夹具。
 * options.now 缺省 = Date.now()（任务 3.8：当前时刻行与 change 最近改动/相对时长的同一
 * 时刻口径；测试注入固定值）。options.freeSlots 缺省不输出名额行（scan phase 传值；纯函数
 * 调用方如测试不受影响）。backlog 清单文本形态不变（executeList 原样：按「## 项目层（目录）」
 * 「## 全局层（目录）」分段，条目行 `- <文件名> — …`）。
 */
export function assembleScanInput(options: {
	readonly cwd: string;
	readonly changesDir?: string;
	readonly now?: number;
	readonly freeSlots?: number;
}): string {
	const changesDir = options.changesDir ?? join(options.cwd, "openspec", "changes");
	const now = options.now ?? Date.now();
	const backlog = listOpenBacklog(options.cwd);
	const changes = listActiveChangesWithActivity(changesDir, now);
	return [
		`## backlog open 条目（两级 scope=all，共 ${backlog.total} 条）`,
		backlog.text || "（无 open 条目）",
		"",
		`## 活跃 openspec change 清单（${changes.length} 个，openspec/changes/ 非 archive）`,
		`当前时刻：${formatLocalTime(now)}（本地）`,
		changes.length > 0 ? changes.map((change) => formatChangeActivityLine(change, now)).join("\n") : "（无活跃 change）",
		"",
		CLASSIFICATION_CONTRACT,
		options.freeSlots === undefined ? "" : dispatchSlotsLine(options.freeSlots),
	]
		.filter((line) => line !== "")
		.join("\n");
}

/**
 * 条目文件在两级 backlog 中的绝对路径（任务书告知 owner，任务 4.6；5.1 第二跑 owner 曾为定位条目
 * 过度调查）：按存在性判定——两层同名的极端情形两条都给；都不存在（竞态 / 已删）给两个候选路径
 * 让 owner 自行核对。项目层 `{cwd}/.pi/backlog/`、全局层 `~/.pi/agent/backlog/`（ADR-0110 两级存储）。
 */
export function backlogEntryPaths(cwd: string, file: string): string[] {
	const candidates = [join(cwd, ".pi", "backlog", file), join(homedir(), ".pi", "agent", "backlog", file)];
	const existing = candidates.filter((path) => existsSync(path));
	return existing.length > 0 ? existing : candidates;
}
