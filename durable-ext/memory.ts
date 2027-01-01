// Pi Durable 扩展：pi-memory 五工具（index / update / edit / delete / rename）+ sections 记忆注入
// 执行层照搬 pi-memory（esbuild 打包成 memory-engine.js），只换壳
import * as fs from "node:fs";
import * as path from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, oneOf, str } from "@earendil-works/pi-schema";
import {
	executeMemoryDelete,
	executeMemoryEdit,
	executeMemoryRename,
	executeMemoryUpdate,
	resolveMemoryInjection,
} from "./memory-engine.js";
import { memoryIndexResult } from "./memory-index.ts";
import { CLUSTER_ROOT } from "./paths.ts";
import { cwdOf, toDurable, type PiResult } from "./shared.ts";

/** pi-memory 源目录（取 prompts / memory-prompt.md 静态文件）；由簇根推导，不写死用户绝对路径 */
export const MEMORY_SRC = path.resolve(CLUSTER_ROOT, "pi-memory");

let updateDescription = "";
try {
	updateDescription = fs.readFileSync(path.join(MEMORY_SRC, "prompts", "update-description.md"), "utf8").trim();
} catch {
	/* 静态文件缺失时用兜底 */
}
let memoryPromptText = "";
try {
	memoryPromptText = fs.readFileSync(path.join(MEMORY_SRC, "memory-prompt.md"), "utf8").trim();
} catch {
	/* ignore */
}

export const MemoryTools = defineExtension({
	name: "memory",
	sections: [
		section("memory", (input) => {
			if (!memoryPromptText) return undefined;
			const cwd = (input.env as { cwd?: string } | undefined)?.cwd ?? process.cwd();
			const injection = resolveMemoryInjection(cwd);
			return [memoryPromptText, injection].filter(Boolean).join("\n\n");
		}),
	],
	tools: [
		defineTool({
			name: "memory_index",
			description: [
				"扫描并返回所有记忆文件的索引清单（L1 全局 + L2 项目）。",
				"从文件名解析 topic 和关键词，返回结构化表格。",
				"输出含「距上次写入（天）」列（距最近一次写入的整天天数，≥ 90 天标 ⚠️）与近重复审计段（同层共享关键词的文件对，只报不合）。",
				"用于：了解已有记忆、判断重复、决定是否新建文件；查陈旧记忆、找近重复候选。",
				"索引正被其他会话写入时，本次查询跳过索引重建并在输出末尾以「索引重建已跳过」行披露，查询结果不受影响。",
			].join("\n"),
			parameters: obj({
				scope: opt(
					oneOf(["all", "L1", "L2"] as const, {
						description: "扫描范围：all=全部，L1=全局，L2=项目。默认 all。",
					}),
				),
			}),
			async execute(args, api) {
				return memoryIndexResult(args.scope, cwdOf(api));
			},
		}),
		defineTool({
			name: "memory_update",
			description: updateDescription,
			parameters: obj({
				fileName: str({ description: "目标文件名，格式 topic--kw1,kw2,kw3.md" }),
				content: str({ description: "完整的记忆文件内容（markdown）" }),
				scope: opt(oneOf(["L1", "L2"] as const, { description: "目标作用域。默认 L2。" })),
			}),
			async execute(args, api) {
				return toDurable(executeMemoryUpdate(args as never, cwdOf(api)) as PiResult);
			},
		}),
		defineTool({
			name: "memory_edit",
			description: [
				"局部编辑既有记忆文件的内容（oldText 须唯一精确命中，缺失/非唯一一律拒绝，不做模糊匹配）。",
				"目标须为 L1/L2 记忆目录内的记忆文件；索引文件 MEMORY.md 不可编辑（自动生成的索引，非记忆内容）。",
				"只改内容不改文件名，不触发索引重建（文件名未变则索引不受影响）。",
				"用于修正正文/描述行的错漏或过时表述；新建记忆用 memory_update，全量重写也用 memory_update。",
			].join("\n"),
			parameters: obj({
				fileName: str({ description: "目标文件名，格式 topic--kw1,kw2.md（须已存在）" }),
				oldText: str({ description: "被替换的精确原文（文件中须唯一；建议先 read 核对原文再复制粘贴）" }),
				newText: str({ description: "替换后的新文本" }),
				scope: opt(oneOf(["L1", "L2"] as const, { description: "目标作用域。默认 L2。" })),
			}),
			async execute(args, api) {
				// 引擎是 async 函数：必须 await 后再交给 toDurable（它同步读 content；传 Promise 会静默得到空输出）
				return toDurable((await executeMemoryEdit(args as never, cwdOf(api))) as PiResult);
			},
		}),
		defineTool({
			name: "memory_delete",
			description: [
				"删除记忆文件并同步重建 MEMORY.md 索引。",
				"目标须为 L1/L2 记忆目录内的记忆文件；索引文件 MEMORY.md 本身不可删除（自动生成的索引，非记忆内容）。",
			].join("\n"),
			parameters: obj({
				fileName: str({ description: "要删除的文件名，格式 topic--kw1,kw2.md（须已存在）" }),
				scope: opt(oneOf(["L1", "L2"] as const, { description: "目标作用域。默认 L2。" })),
			}),
			async execute(args, api) {
				return toDurable((await executeMemoryDelete(args as never, cwdOf(api))) as PiResult);
			},
		}),
		defineTool({
			name: "memory_rename",
			description: [
				"重命名记忆文件（同层 L1→L1 / L2→L2；跨层重组请用 memory_delete + memory_update）。",
				"新文件名须为 topic--kw1,kw2.md 格式：topic 为英文短标识（非 ASCII 拒绝）；kw 最多 5 条、每条必须带受控 facet 前缀（tech-技术栈 / domain-知识领域 / entity-项目专名 / behavior-操作行为 / pitfall-坑标记），缺前缀、非法 facet 或非法字符均拒绝。",
				"文件名 kw 段是路由词表唯一真相源（ADR-045），改名即改词表。与既有文件同 topic 冲突则拒绝并提示合并或删除。",
				"索引位置：L1 索引在 agent 根 ~/.pi/agent/MEMORY.md，L2 索引在项目 .pi/memory/MEMORY.md（两层布局不同构，勿从 L2 外推 L1）；改名后索引自动同步。",
			].join("\n"),
			parameters: obj({
				from: str({ description: "源文件名（须已存在）" }),
				to: str({ description: "目标文件名，格式 topic--kw1,kw2.md（须不存在且过 facet 校验）" }),
				scope: opt(oneOf(["L1", "L2"] as const, { description: "from 所在作用域。默认 L2。" })),
				toScope: opt(oneOf(["L1", "L2"] as const, { description: "to 所在作用域。默认随 scope；跨层组合会被拒绝。" })),
			}),
			async execute(args, api) {
				return toDurable((await executeMemoryRename(args as never, cwdOf(api))) as PiResult);
			},
		}),
	],
});
