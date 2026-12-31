// durable 侧命令模板展开（change durable-router-owner-worker 任务 6.6，design D14 ②）
//
// pi-coding-agent 未公开导出 expandPromptTemplate（core/prompt-templates.js 不在 exports 映射，
// 仅 `.` / `./rpc-entry`），故原生实现；语义逐条照搬 pi 1.12.0 dist（本仓 node_modules 内
// @earendil-works/pi-coding-agent/dist/core/prompt-templates.js），漂移由 tests/expand-command.test.ts
// 契约测试兜底（对该 dist 同名函数逐字对照 + 对真实模板目录逐个展开）。
//
// 模板来源（design D14 ②，与 pi 同）：
//   全局 ~/.pi/agent/prompts/*.md（顶层非递归）先载，项目 <cwd>/.pi/prompts/*.md 后载；
//   同名命令全局赢（pi 用 Array.find 取先载入者，first-wins）。
//   `/` 开头才尝试展开；命令名未命中模板 → 原样返回（pi expandPromptTemplate 同口径）。
//
// 与 pi 的一处已知实现差异（不影响展开文本）：pi 对 frontmatter 做 YAML parse（提取
// description / argument-hint 供命令补全 UI），parse 失败则跳过该模板；durable 无补全 UI、
// 展开文本只取 body，故 frontmatter 只做文本级剥离（--- 定界），无 YAML 解析失败路径。
// 真实模板（~/.pi/agent/prompts/opsx-*.md）均为简单 key: value frontmatter，两种读法 body 一致。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseCommandArgs, substituteArgs } from "./command-args.ts";

export { parseCommandArgs, substituteArgs };

/** 一个已加载的命令模板：name = 文件名去 .md，body = frontmatter 剥离后的正文 */
export interface CommandTemplate {
	name: string;
	body: string;
	filePath: string;
}

/** frontmatter 文本级剥离（照搬 pi extractFrontmatter：BOM、换行规范化、`---` 定界、body trim） */
function stripFrontmatter(content: string): string {
	const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	if (!normalized.startsWith("---")) return normalized;
	const endIndex = normalized.indexOf("\n---", 3);
	if (endIndex === -1) return normalized;
	return normalized.slice(endIndex + 4).trim();
}

/** 顶层非递归扫描目录下直接子 .md 文件（目录缺失/不可读返回空，与 pi loadTemplatesFromDir 同口径） */
function loadTemplatesFromDir(dir: string): CommandTemplate[] {
	const templates: CommandTemplate[] = [];
	if (!existsSync(dir)) return templates;
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return templates;
	}
	for (const entry of entries) {
		const fullPath = join(dir, entry.name);
		let isFile = entry.isFile();
		if (entry.isSymbolicLink()) {
			try {
				isFile = statSync(fullPath).isFile();
			} catch {
				continue;
			}
		}
		if (isFile && entry.name.endsWith(".md")) {
			try {
				templates.push({
					name: entry.name.replace(/\.md$/, ""),
					body: stripFrontmatter(readFileSync(fullPath, "utf-8")),
					filePath: fullPath,
				});
			} catch {
				/* 读失败跳过（与 pi 同：该文件不成为模板） */
			}
		}
	}
	return templates;
}

/** 全局 prompts 目录（默认 ~/.pi/agent/prompts；测试经 opts 注入临时目录） */
function globalPromptsDirOf(opts?: { globalPromptsDir?: string }): string {
	return opts?.globalPromptsDir ?? join(homedir(), ".pi", "agent", "prompts");
}

function isUnderPath(target: string, root: string): boolean {
	const normalizedRoot = resolve(root);
	if (target === normalizedRoot) return true;
	const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
	return target.startsWith(prefix);
}

/**
 * 加载命令模板：全局先载、项目后载（同名命令消费方 find 首中 ⇒ 全局赢，与 pi 一致）。
 * 项目级目录 = <cwd>/.pi/prompts/；两者为同一路径时项目层不重复载入。
 */
export function loadCommandTemplates(cwd: string, opts?: { globalPromptsDir?: string }): CommandTemplate[] {
	const templates: CommandTemplate[] = [];
	const globalDir = globalPromptsDirOf(opts);
	templates.push(...loadTemplatesFromDir(globalDir));
	const projectPromptsDir = resolve(cwd, ".pi", "prompts");
	if (!isUnderPath(projectPromptsDir, globalDir)) {
		templates.push(...loadTemplatesFromDir(projectPromptsDir));
	}
	return templates;
}

/**
 * 展开命令：`/name args` → 模板正文替换占位符后的全文。
 * 接入点（design D14 ②）：
 *   (a) web POST /send（workbench.ts）——`/` 开头的用户输入先经此展开再 submit；
 *   (b) 程序派单——router loop 阶段命令（tasks 6.11 的 `router:stage:…` 触发）统一经此展开，
 *       保证程序派单与用户在 pi 里敲同一命令得到同一文本（spec「网页与程序派单的命令展开一致」）。
 * 非 `/` 开头或命令名未命中模板 → 原样返回。
 */
export function expandCommand(text: string, cwd: string, opts?: { globalPromptsDir?: string }): string {
	if (!text.startsWith("/")) return text;
	const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return text;
	const templateName = match[1];
	const argsString = match[2] ?? "";
	const template = loadCommandTemplates(cwd, opts).find((t) => t.name === templateName);
	if (template) {
		return substituteArgs(template.body, parseCommandArgs(argsString));
	}
	return text;
}
