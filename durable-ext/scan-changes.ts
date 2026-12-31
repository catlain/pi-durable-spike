// 活跃 openspec change 清单的目录活跃度采集与渲染（change durable-router-owner-worker 任务 3.8；
// design D12：change 目录刚建 / 近期在改是「有人在做」最廉价的确定性信号，扫描输入逐项附最近改动
// 时间，省掉 router 模型逐个 ls——spec「活跃 change 清单附最近改动时间」场景）。
// 独立成文件的原因：scan-input.ts 已近 shepherd 200 行阈值，采集 + 渲染逻辑落新文件。
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** 一个活跃 change 的目录名与其最近改动时刻（顶层文件 mtime 最大值；空目录 / 无文件为 undefined）。 */
export type ChangeActivity = {
	readonly name: string;
	readonly lastModifiedMs?: number;
};

/**
 * 活跃 openspec change 清单（含目录活跃度）：changesDir 顶层目录名（升序），排除 archive/。
 * lastModifiedMs = 该 change 目录**顶层文件**（仅 isFile 条目，不含子目录）mtime 的最大值；
 * 空目录 / 无文件为 undefined（spec「空目录 SHALL 如实标注」）。now 参数 = 本轮扫描的当前时刻，
 * 与 assembleScanInput 的 options.now 同源注入（同一轮用同一时刻口径）；采集本身不消费它，
 * 保留以保持「清单事实 + 时刻」成对传递的签名稳定（渲染相对时长由调用方实现）。
 */
export function listActiveChangesWithActivity(changesDir: string, now: number): ChangeActivity[] {
	void now;
	if (!existsSync(changesDir)) return [];
	return readdirSync(changesDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== "archive")
		.map((entry): ChangeActivity => {
			const dirPath = join(changesDir, entry.name);
			let lastModifiedMs: number | undefined;
			let names: string[];
			try {
				names = readdirSync(dirPath);
			} catch {
				return { name: entry.name };
			}
			for (const name of names) {
				try {
					const st = statSync(join(dirPath, name));
					if (!st.isFile()) continue;
					if (lastModifiedMs === undefined || st.mtimeMs > lastModifiedMs) lastModifiedMs = st.mtimeMs;
				} catch {
					// 单个条目 stat 失败（竞态删除等）：跳过，不让一轮扫描崩
				}
			}
			return { name: entry.name, lastModifiedMs };
		})
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 本地时刻 YYYY-MM-DD HH:MM（渲染「当前时刻」行与 change 最近改动时间共用）。 */
export function formatLocalTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 相对时长文案（相对时长取整口径：<60 分钟按分钟、<24 小时按小时、否则按天，均向下取整；
 * 负差值按 0 处理——mtime 晚于 now 的时钟漂移不显示负数）。 minute/秒级粒度不区分，
 * 「刚改动」与「0 分钟前」如实同文。
 */
function formatRelativeAge(ms: number, now: number): string {
	const diff = Math.max(0, now - ms);
	const minutes = Math.floor(diff / 60_000);
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.floor(diff / 3_600_000);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.floor(diff / 86_400_000)} 天前`;
}

/**
 * 清单行渲染：`- <name>（最近改动 YYYY-MM-DD HH:MM，N 分钟/小时/天前）`；空目录 → `- <name>（空目录）`。
 * 行首仍是 `- ` 前缀（与 backlog 条目行同形）但名后紧跟全角括号，不构成 dispatch 排序锚
 * `- <backlog 文件名>`（文件名带 .md 后缀，且锚要求名后为行尾或半角空格）的匹配，锚定不受影响。
 */
export function formatChangeActivityLine(change: ChangeActivity, now: number): string {
	if (change.lastModifiedMs === undefined) return `- ${change.name}（空目录）`;
	return `- ${change.name}（最近改动 ${formatLocalTime(change.lastModifiedMs)}，${formatRelativeAge(change.lastModifiedMs, now)}）`;
}
