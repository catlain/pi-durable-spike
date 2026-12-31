// durable 侧 pi 机制对等层·系统提示词（change durable-router-owner-worker 任务 6.5，design D14 ①）
//
// skills 段：复用 pi-coding-agent 公开导出 loadSkills() + formatSkillsForPrompt()（单一来源，SHALL NOT
// 重写合并逻辑——spec durable-session-hierarchy「durable 会话与 pi 机制对等」）；加载顺序与同名语义由
// pi 代码决定：先载全局 ~/.pi/agent/skills/ 再载项目 <cwd>/.pi/skills/，同名 first-wins ⇒ 同名全局赢。
// fileReadTool 传 "read"：durable CodingTools 提供 read 工具，模型经它加载 SKILL.md（spec Scenario）。
// agents 段：全局 ~/.pi/agent/AGENTS.md + 项目 <cwd>/AGENTS.md（与 pi 的项目指令加载同口径）。
//
// pi-coding-agent 经动态 import 引入：未安装/不可用时该段为空并 console 告警（不静默降级——spec 要求）；
// 告警只发一次（section 每次 run 都渲染，不设一次性标记会刷屏）。动态 import 用 ESM import()：
// 静态 import 在包缺失时模块加载直接硬失败，无法实现降级语义。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";

type SkillsModule = {
	loadSkills: (options: { cwd: string; agentDir: string; skillPaths: string[]; includeDefaults: boolean }) => {
		skills: Array<{ name: string; description: string; filePath: string }>;
		diagnostics: unknown[];
	};
	formatSkillsForPrompt: (skills: unknown[], fileReadTool?: "read" | "bash" | "indirect") => string;
};

let skillsModule: SkillsModule | undefined;
let skillsWarned = false;

/** 动态加载 pi-coding-agent（缓存加载结果）；失败时 console 告警一次并返回 undefined。
 * 解析顺序（建岛仓后 node_modules 不再实体化宿主包）：先经簇根 _sdk-link 相对路径（指向宿主全局 SDK），
 * 再退裸包名（历史实体或 pi 宿主环境）。 */
async function loadSkillsModule(): Promise<SkillsModule | undefined> {
	if (skillsModule) return skillsModule;
	const candidates = [
		"../../_sdk-link/dist/index.js",
		"@earendil-works/pi-coding-agent",
	];
	let lastError: unknown;
	for (const specifier of candidates) {
		try {
			skillsModule = (await import(specifier)) as SkillsModule;
			return skillsModule;
		} catch (error) {
			lastError = error;
		}
	}
	if (!skillsWarned) {
		skillsWarned = true;
		console.warn(
			"[pi-context] @earendil-works/pi-coding-agent 不可用，skills 段为空：",
			lastError instanceof Error ? lastError.message : String(lastError),
		);
	}
	return undefined;
}

/** cwd 取会话执行环境（与 memory section 同法）；缺省回落进程 cwd */
function cwdOf(input: { env?: { cwd?: string } }): string {
	return input.env?.cwd ?? process.cwd();
}

function readIfExists(filePath: string): string | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return readFileSync(filePath, "utf-8").trim();
	} catch {
		return undefined;
	}
}

export const PiContext = defineExtension({
	name: "pi-context",
	sections: [
		section("skills", async (input) => {
			const mod = await loadSkillsModule();
			if (!mod) return undefined;
			const cwd = cwdOf(input);
			try {
				const { skills } = mod.loadSkills({
					cwd,
					agentDir: join(homedir(), ".pi", "agent"),
					skillPaths: [],
					includeDefaults: true,
				});
				if (skills.length === 0) return undefined;
				return mod.formatSkillsForPrompt(skills, "read");
			} catch (error) {
				console.warn("[pi-context] loadSkills 失败，skills 段为空：", error instanceof Error ? error.message : String(error));
				return undefined;
			}
		}),
		section("agents", (input) => {
			const cwd = cwdOf(input);
			const parts = [
				readIfExists(join(homedir(), ".pi", "agent", "AGENTS.md")),
				readIfExists(join(cwd, "AGENTS.md")),
			].filter((text): text is string => Boolean(text));
			if (parts.length === 0) return undefined;
			return parts.join("\n\n");
		}),
	],
});
