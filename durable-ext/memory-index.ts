// memory_index 工具逻辑（照搬 pi-memory/index.ts 内联实现），抽成函数便于测试与行数控制
import * as fs from "node:fs";
import * as path from "node:path";
import {
	AGENT_DIR,
	MAX_FILE_LINES,
	auditSectionText,
	isLockTimeoutError,
	rebuildIndex,
	scanMemoryDir,
	withIndexLock,
} from "./memory-engine.js";
import { toDurable, type PiResult } from "./shared.ts";

/** 陈旧阈值（天）——天龄 ≥ STALE_DAYS 的行带 ⚠️（设计 D4） */
const STALE_DAYS = 90;

type Entry = { scope: string; name: string; topic?: string; keywords: string[]; lines: number; description?: string };

export function memoryIndexResult(scopeArg: string | undefined, cwd: string) {
	const l1Dir = path.join(AGENT_DIR, "memory");
	const l2Dir = path.join(cwd, ".pi", "memory");
	const entries: Entry[] = [];
	const l1Entries: Entry[] = [];
	const l2Entries: Entry[] = [];
	const rebuildSkipped: string[] = [];
	const scope = scopeArg ?? "all";

	if (scope !== "L2") {
		l1Entries.push(...(scanMemoryDir(l1Dir, "L1") as never[]));
		entries.push(...l1Entries);
		const l1IndexPath = path.join(AGENT_DIR, "MEMORY.md");
		if (fs.existsSync(l1Dir)) {
			try {
				withIndexLock(l1IndexPath, () => rebuildIndex(l1Dir, l1IndexPath, "L1"));
			} catch (err) {
				if (!isLockTimeoutError(err)) throw err;
				rebuildSkipped.push(`L1 索引重建已跳过: ${(err as Error).message}`);
			}
		}
	}
	if (scope !== "L1") {
		l2Entries.push(...(scanMemoryDir(l2Dir, "L2") as never[]));
		entries.push(...l2Entries);
		const l2IndexPath = path.join(cwd, ".pi", "memory", "MEMORY.md");
		if (fs.existsSync(l2Dir)) {
			try {
				withIndexLock(l2IndexPath, () => rebuildIndex(l2Dir, l2IndexPath, "L2"));
			} catch (err) {
				if (!isLockTimeoutError(err)) throw err;
				rebuildSkipped.push(`L2 索引重建已跳过: ${(err as Error).message}`);
			}
		}
	}

	if (entries.length === 0) {
		return toDurable({
			content: [
				{
					type: "text",
					text: `未找到任何记忆文件。${rebuildSkipped.length > 0 ? `\n⚠️ ${rebuildSkipped.join("\n⚠️ ")}` : ""}`,
				},
			],
			details: {},
		} as PiResult);
	}

	entries.sort((a, b) => (a.scope !== b.scope ? (a.scope === "L1" ? -1 : 1) : a.name.localeCompare(b.name)));
	const lines: string[] = ["# 记忆文件索引\n"];
	let currentScope = "";
	for (const e of entries) {
		if (e.scope !== currentScope) {
			currentScope = e.scope;
			const scopeDir = e.scope === "L1" ? l1Dir : l2Dir;
			lines.push(`\n## ${e.scope} — ${scopeDir}\n`);
			lines.push("| topic | keywords | 行数 | 距上次写入（天） | 描述 |");
			lines.push("|-------|----------|------|------|------|");
		}
		const topic = e.topic || e.name;
		const kws = (e.keywords ?? []).join(", ") || "";
		const lineWarning = e.lines > MAX_FILE_LINES ? " ⚠️" : "";
		let ageText = "-";
		try {
			const scopeDir = e.scope === "L1" ? l1Dir : l2Dir;
			const mtimeMs = fs.statSync(path.join(scopeDir, e.name)).mtimeMs;
			const ageDays = Math.floor((Date.now() - mtimeMs) / (1000 * 60 * 60 * 24));
			ageText = `${ageDays}${ageDays >= STALE_DAYS ? " ⚠️" : ""}`;
		} catch {
			/* 扫描后文件被删（竞态）→ 天龄不可得，显示占位符 */
		}
		lines.push(`| ${topic} | ${kws} | ${e.lines}${lineWarning} | ${ageText} | ${e.description ?? ""} |`);
	}
	if (scope !== "L2") lines.push(...(auditSectionText("L1", l1Entries as never) as string[]));
	if (scope !== "L1") lines.push(...(auditSectionText("L2", l2Entries as never) as string[]));
	if (rebuildSkipped.length > 0) {
		lines.push(
			"",
			`⚠️ ${rebuildSkipped.join("\n⚠️ ")}`,
			"⚠️ 索引正被其他会话写入占用，本次查询结果不受影响；下次查询将自动重建。",
		);
	}
	return toDurable({ content: [{ type: "text", text: lines.join("\n") }], details: {} } as PiResult);
}
