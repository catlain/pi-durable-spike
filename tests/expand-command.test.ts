// 命令模板展开契约测试（change durable-router-owner-worker 任务 6.6，design D14 ②）
//
// durable 侧 expandCommand 是原生实现（pi 未公开导出 expandPromptTemplate），语义一致性由三层断言兜底：
//  1. 真实模板目录契约：对 ~/.pi/agent/prompts/ 顶层全部真实模板逐个展开，与 pi 1.12.0 dist
//     （依赖树内 @earendil-works/pi-coding-agent/dist/core/prompt-templates.js）同函数输出逐字对照；
//  2. 替换语义逐条对照：$1/$2 位置参数、$ARGUMENTS/$@ 整体、${N:-default}/${@:-default} 缺省、
//     ${@:N}/${@:N:L} 切片、bash 引号规则（词中撇号 / 未闭合引号 / 转义）——两边一致；
//  3. 目录优先级：同名命令全局赢（先载全局、find 首中），与 pi 同夹具对照。
// dist 显式路径仅测试对照用，生产代码 SHALL NOT import（pi 若日后公开导出再切换复用，design D14 风险项）。
// 只读纪律：~/.pi/agent/prompts/ 与 ~/.pi/agent/AGENTS.md 为 Quant 锚定文件，本测试只读不改；
// 项目级覆盖用例用临时目录夹具，不写真实 .pi/。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expandCommand, loadCommandTemplates, parseCommandArgs, substituteArgs } from "../durable-ext/prompt-templates";

// 契约对照锚：pi-coding-agent 1.12.0 dist 同名函数——建岛仓后 node_modules 不再实体化宿主包，
// 先经簇根 _sdk-link 相对路径解析，再退依赖树路径（历史实体）。
const contractUrl = (() => {
	const candidates = [
		new URL("../../_sdk-link/dist/core/prompt-templates.js", import.meta.url).href,
		new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/prompt-templates.js", import.meta.url).href,
	];
	return candidates.find((href) => {
		try {
			return new URL(href).protocol === "file:";
		} catch {
			return false;
		}
	}) ?? candidates[0];
})();
type PromptTemplateLike = { name: string; description: string; content: string; filePath: string };
const piMod = (await import(contractUrl)) as {
	parseCommandArgs: (s: string) => string[];
	substituteArgs: (c: string, args: string[]) => string;
	loadPromptTemplates: (o: {
		cwd: string;
		agentDir: string;
		promptPaths: string[];
		includeDefaults: boolean;
	}) => { templates: PromptTemplateLike[] };
	expandPromptTemplate: (text: string, templates: PromptTemplateLike[]) => string;
};

// workbench 运行形态的真实 cwd = 簇根（pi-durable-spike 的父目录）；簇根无 .pi/prompts/，无项目级干扰
const CLUSTER_CWD = resolve(process.cwd(), "..");
const AGENT_DIR = join(homedir(), ".pi", "agent");

describe("契约对照：真实模板目录 ~/.pi/agent/prompts/ 逐个展开 vs pi 1.12.0 dist", () => {
	it("模板名集合一致（顶层非递归：10 个 opsx-* + role-agent）", () => {
		const mine = loadCommandTemplates(CLUSTER_CWD).map((t) => t.name).sort();
		const pi = piMod
			.loadPromptTemplates({ cwd: CLUSTER_CWD, agentDir: AGENT_DIR, promptPaths: [], includeDefaults: true })
			.templates.map((t) => t.name)
			.sort();
		expect(mine).toEqual(pi);
		expect(mine.length).toBeGreaterThanOrEqual(10);
		expect(mine).toContain("opsx-apply");
		expect(mine).toContain("role-agent");
	});

	it("逐个模板 × 参数形态展开结果逐字相等", () => {
		const mine = loadCommandTemplates(CLUSTER_CWD);
		const pi = piMod.loadPromptTemplates({ cwd: CLUSTER_CWD, agentDir: AGENT_DIR, promptPaths: [], includeDefaults: true }).templates;
		const argForms = ["", "durable-router-owner-worker", "a b c", '"带 空 格"', "a 'b c' d"];
		let checked = 0;
		for (const t of mine) {
			for (const argForm of argForms) {
				const input = argForm ? `/${t.name} ${argForm}` : `/${t.name}`;
				expect(expandCommand(input, CLUSTER_CWD), `diverges on ${input}`).toBe(piMod.expandPromptTemplate(input, pi));
				checked++;
			}
		}
		expect(checked).toBe(mine.length * argForms.length);
	});

	it("真实模板展开为正文：不含 frontmatter 定界符", () => {
		for (const t of loadCommandTemplates(CLUSTER_CWD)) {
			const expanded = expandCommand(`/${t.name}`, CLUSTER_CWD);
			expect(expanded.startsWith("---")).toBe(false);
			expect(expanded).not.toContain("argument-hint:");
		}
	});
});

describe("替换语义逐条对照（parseCommandArgs / substituteArgs vs pi dist）", () => {
	// [模板正文, 参数串] —— 覆盖 pi docs/prompt-templates.md 替换表与引号规则
	const cases: Array<[string, string]> = [
		["$1 and $2", "a b"], // $1/$2 位置参数
		["third:[$3]", "a"], // 缺位位置参数 → 空串
		["all: $ARGUMENTS", "a b c"], // $ARGUMENTS 整体
		["all: $@", "a b c"], // $@ 整体
		["[${1:-def}]", ""], // ${1:-default} 缺省生效
		["[${1:-def}]", "x"], // ${1:-default} 有参
		["[${@:-def}]", ""], // ${@:-default} 缺省
		["[${@:-def}]", "p q"], // ${@:-default} 有参
		["[${@:2}]", "a b c"], // 切片：从第 2 个起
		["[${@:2:1}]", "a b c"], // 切片：第 2 个起取 1 个
		["[${@:0}]", "a b"], // bash 惯例：位置 0 视作 1
		['[$1]', '"the \\"fast\\" path"'], // 引号内转义引号
		["[$1]", "doesn't"], // 词中撇号不开启引号
		["[$1]", "'unclosed quote"], // 未闭合引号按字面
		["[$1][$2]", '"a b" c'], // 引号参数 + 位置参数
	];
	for (const [content, argsString] of cases) {
		it(`${JSON.stringify(content)} <- ${JSON.stringify(argsString)}`, () => {
			const args = parseCommandArgs(argsString);
			expect(args, "parseCommandArgs").toEqual(piMod.parseCommandArgs(argsString));
			expect(substituteArgs(content, args), "substituteArgs").toBe(piMod.substituteArgs(content, args));
		});
	}
});

describe("目录来源与同名优先级（临时目录夹具，不写真实 .pi/）", () => {
	let globalDir: string;
	let globalRoot: string;
	let cwd: string;
	beforeAll(() => {
		// pi 的全局目录 = <agentDir>/prompts（非任意名目录），夹具按此形态构造：globalRoot/prompts
		globalRoot = mkdtempSync(join(tmpdir(), "pt-global-"));
		globalDir = join(globalRoot, "prompts");
		mkdirSync(globalDir, { recursive: true });
		cwd = mkdtempSync(join(tmpdir(), "pt-cwd-"));
		writeFileSync(join(globalDir, "shared.md"), "---\ndescription: g\n---\nGLOBAL BODY $1");
		writeFileSync(join(globalDir, "only-global.md"), "ONLY GLOBAL");
		mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "prompts", "shared.md"), "PROJECT BODY");
		writeFileSync(join(cwd, ".pi", "prompts", "only-project.md"), "ONLY PROJECT $1");
	});
	afterAll(() => {
		rmSync(globalRoot, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	it("同名命令全局赢（先载全局、find 首中，与 pi 同）", () => {
		const opts = { globalPromptsDir: globalDir };
		expect(expandCommand("/shared", cwd, opts)).toBe("GLOBAL BODY ");
		// 同夹具对照 pi：同名全局赢方向一致
		const pi = piMod
			.loadPromptTemplates({ cwd, agentDir: globalRoot, promptPaths: [], includeDefaults: true })
			.templates;
		expect(piMod.expandPromptTemplate("/shared", pi)).toBe(expandCommand("/shared", cwd, opts));
	});

	it("仅项目有 → 项目版生效；仅全局有 → 全局版生效", () => {
		const opts = { globalPromptsDir: globalDir };
		expect(expandCommand("/only-project x", cwd, opts)).toBe("ONLY PROJECT x");
		expect(expandCommand("/only-global", cwd, opts)).toBe("ONLY GLOBAL");
	});

	it("全局目录缺失不炸（项目级仍可用）", () => {
		expect(expandCommand("/shared", cwd, { globalPromptsDir: join(tmpdir(), "pt-nonexistent-") })).toBe("PROJECT BODY");
	});
});

describe("expandCommand 行为（pi expandPromptTemplate 同口径）", () => {
	it("非 `/` 开头原样返回", () => {
		expect(expandCommand("普通输入 / 不展开", CLUSTER_CWD)).toBe("普通输入 / 不展开");
	});

	it("未知命令原样返回（未命中模板返回原文，与 pi 对照）", () => {
		const input = "/no-such-command-xyz args here";
		const pi = piMod.loadPromptTemplates({ cwd: CLUSTER_CWD, agentDir: AGENT_DIR, promptPaths: [], includeDefaults: true }).templates;
		expect(expandCommand(input, CLUSTER_CWD)).toBe(input);
		expect(expandCommand(input, CLUSTER_CWD)).toBe(piMod.expandPromptTemplate(input, pi));
	});

	it("真实命令带参数：/opsx-apply <change> 展开正文含默认值替换", () => {
		// opsx-apply.md 的参数行含 ${1:-...} 形态缺省——无参展开时落 default，与 pi 逐字对照已覆盖；
		// 此处补一条冒烟：展开结果含 opsx-apply 正文特征词
		const body = readFileSync(join(AGENT_DIR, "prompts", "opsx-apply.md"), "utf-8");
		const expanded = expandCommand("/opsx-apply durable-router-owner-worker", CLUSTER_CWD);
		expect(expanded.length).toBeGreaterThan(100);
		expect(expanded).not.toBe("/opsx-apply durable-router-owner-worker");
		expect(body).toContain("opsx-apply");
	});
});

describe("web POST /send 接入回归（workbench.ts，design D14 ② (a)）", () => {
	it("send 处理经 expandCommand 展开、submit 展开后的文本", () => {
		const src = readFileSync(new URL("../workbench.ts", import.meta.url), "utf8");
		expect(src).toContain("expandCommand(raw, WORKDIR)");
		expect(src).toContain("content: expanded");
	});
});
