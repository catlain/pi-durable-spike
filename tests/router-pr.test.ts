// 提 PR 流程测试（change durable-router-pr-gate 任务 3.2，design D6；router-pr.ts / router-pr-body.ts）。
// 断言面（随批测试⑤—⑧ + PR 正文纯函数）：
// ⑤ push refspec 正向断言（工作分支而非默认分支，任务 8.2 补缺）+ 假 gh 断言 --base = 默认分支 /
//   --head = 工作分支 / 标题 = 提交说明首行 /
//   create 正文无兄弟段；≥2 仓第二轮 gh pr edit 正文含兄弟 PR 链接、条目名、route、curl 提示；
// ⑥ 失败三态——push 失败（全文留痕、不产 prs、gh 未被调用）/ 双仓第二仓 create 失败（已成功仓如实返回、
//   不执行互引）/ create 报 already exists（解析 URL 复用，重试兜底）+ edit 失败（backfilled=false、prs 全返回）；
// ⑦ 重试幂等——existing open 记录 → 不重复 create（spy 断言）、复用 URL；
// ⑧ SHALL NOT push 默认分支——分支 = 默认分支 → 拒绝执行 push（无 push / gh 调用）。
// 隔离纪律（任务书硬约束）：git push 只推临时 bare 远端（file 路径，worktree-testkit 夹具）；gh 全部假实现
//（fakeGh：记录调用参数与 body 文件内容、返回预设 URL）；不碰真实远端、不调真实 gh、不在真实
// ~/.pi/agent.worktrees 下建目录。假面与双仓夹具单源在 tests/support/worktree-testkit.ts。
import { afterEach, describe, expect, it } from "vitest";
import { buildPrBody, firstLineOf, prNumberFromUrl } from "../durable-ext/router-pr-body";
import { pushAndCreatePrs } from "../durable-ext/router-pr";
import type { GhRunner } from "../durable-ext/router-pr-types";
import { fakeGh, fakeGit, makePrTargets, type GhCall } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

const BODY = { entryName: "c.md", route: "quick_fix", message: "fix: 快速修复落地\n\n多行正文。" };

describe("buildPrBody / firstLineOf / prNumberFromUrl（纯函数）", () => {
	it("正文含条目名 / route / change 名（如有）/ 提交说明 / curl 提示；无兄弟段写「仅此一张」", () => {
		const text = buildPrBody({ ...BODY, changeName: "durable-router-pr-gate" });
		expect(text).toContain("## 条目");
		expect(text).toContain("`c.md`");
		expect(text).toContain("分诊 route：quick_fix");
		expect(text).toContain("change：durable-router-pr-gate");
		expect(text).toContain("## 提交说明");
		expect(text).toContain("fix: 快速修复落地");
		expect(text).toContain("多行正文。");
		expect(text).toContain("curl -X POST http://127.0.0.1:4173/api/pr-check");
		expect(text).toContain("本条目仅此一张 PR。");
		const minimal = buildPrBody({ entryName: "x.md", message: "m" });
		expect(minimal).not.toContain("route");
		expect(minimal).not.toContain("change：");
		const linked = buildPrBody({ ...BODY, siblingLinks: ["[pi-backlog](https://example.com/pull/12)"] });
		expect(linked).toContain("[pi-backlog](https://example.com/pull/12)");
		expect(linked).not.toContain("仅此一张");
	});

	it("正文含冲突处置提示一行（change router-pr-conflict-reconcile 任务 4.6）：CONFLICTING → 审查会话 rebase 解冲突，Router 不处理", () => {
		const text = buildPrBody({ ...BODY, changeName: "router-pr-conflict-reconcile" });
		expect(text).toContain(
			"> 若本 PR 显示 CONFLICTING，请审查会话 rebase 到 base 分支最新提交解冲突后 force-with-lease push；Router 不处理冲突（不 rebase、不打回）。",
		);
		// 提示行紧跟在 curl 提前唤醒提示之后（同一尾段）
		const curlLine = text.split("\n").find((line) => line.includes("curl -X POST"));
		const conflictLine = text.split("\n").find((line) => line.includes("若本 PR 显示 CONFLICTING"));
		expect(curlLine).toBeDefined();
		expect(conflictLine).toBeDefined();
		expect(text.split("\n").indexOf(conflictLine!)).toBe(text.split("\n").indexOf(curlLine!) + 1);
		expect(buildPrBody({ entryName: "x.md", message: "m" })).toContain("Router 不处理冲突"); // 无兄弟段也写
	});

	it("firstLineOf 取首行；prNumberFromUrl 解析尾段编号", () => {
		expect(firstLineOf("标题行\n正文")).toBe("标题行");
		expect(firstLineOf("")).toBe("");
		expect(prNumberFromUrl("https://github.com/o/r/pull/123")).toBe(123);
		expect(prNumberFromUrl("https://github.com/o/r/pull/x")).toBeUndefined();
	});
});

describe("pushAndCreatePrs · push + createPr + 互引回填（任务 3.2，design D6）", () => {
	it("⑤ 双仓：push refspec = 工作分支（不推默认分支）+ create 参数（--base 默认分支 / --head 工作分支 / 标题 = 首行）；第二轮 edit 正文含兄弟 PR 链接", async () => {
		const { targets } = makePrTargets();
		const calls: GhCall[] = [];
		const gitCalls: string[] = [];
		const result = await pushAndCreatePrs(targets, BODY, { runGit: fakeGit(gitCalls), runGh: fakeGh({}, calls) });
		expect(result.ok).toBe(true);
		// push refspec 正向断言（任务 8.2「不 push 默认分支」）：每仓 `git push -u origin <workbench/…>`，
		// refspec 逐字为工作分支、无一条推 master / main（⑧ 是默认分支拒绝的负向面，此处补正向面）
		expect(gitCalls.filter((line) => line.startsWith("push "))).toEqual([
			"push -u origin workbench/d1-agent",
			"push -u origin workbench/d1-pi-backlog",
		]);
		expect(result.backfilled).toBe(true);
		// prs 可直接写 DispatchRecord.prs[]：仓短名 / 仓根 / 分支 / phase / 编号 / URL / open
		expect(result.prs).toHaveLength(2);
		expect(result.prs[0]).toMatchObject({ repo: "agent-home", branch: "workbench/d1-agent", phase: "work", state: "open", number: 11 });
		expect(result.prs[1]).toMatchObject({ repo: "pi-backlog", branch: "workbench/d1-pi-backlog", phase: "work", state: "open", number: 12 });
		expect(result.prs[1].url).toContain("/pull/12");
		// create 调用：两仓各一次，--base 各取本仓默认分支（外层 master / 岛仓 main）
		const creates = calls.filter((call) => call.args[1] === "create");
		expect(creates).toHaveLength(2);
		expect(creates[0]!.args[creates[0]!.args.indexOf("--base") + 1]).toBe("master");
		expect(creates[1]!.args[creates[1]!.args.indexOf("--base") + 1]).toBe("main");
		expect(creates[0]!.args[creates[0]!.args.indexOf("--head") + 1]).toBe("workbench/d1-agent");
		expect(creates[0]!.args[creates[0]!.args.indexOf("--title") + 1]).toBe("fix: 快速修复落地");
		// 创建阶段正文无兄弟段；互引回填阶段（edit）正文含兄弟 PR 链接 + curl 提示
		expect(creates[0]!.bodyText).toContain("本条目仅此一张 PR。");
		const edits = calls.filter((call) => call.args[1] === "edit");
		expect(edits).toHaveLength(2);
		expect(edits[0]!.bodyText).toContain(result.prs[1]!.url);
		expect(edits[1]!.bodyText).toContain(result.prs[0]!.url);
		expect(edits[0]!.bodyText).toContain("`c.md`");
		expect(edits[0]!.bodyText).toContain("curl -X POST http://127.0.0.1:4173/api/pr-check");
	});

	it("⑥ push 失败：全文留痕、不产 prs、gh 未被调用", async () => {
		const { targets } = makePrTargets();
		const gitCalls: string[] = [];
		const ghCalls: GhCall[] = [];
		const result = await pushAndCreatePrs(targets, BODY, {
			runGit: fakeGit(gitCalls, { cmd: "push", message: "remote: access denied\nfatal: 无法推送到远端" }),
			runGh: fakeGh({}, ghCalls),
		});
		expect(result.ok).toBe(false);
		expect(result.prs).toHaveLength(0);
		expect(result.text).toContain("push / 提 PR 失败");
		expect(result.text).toContain("fatal: 无法推送到远端");
		expect(ghCalls).toHaveLength(0);
		expect(gitCalls.some((line) => line.startsWith("push "))).toBe(true);
	});

	it("⑥ 双仓第二仓 create 失败：已成功仓如实返回 prs、失败全文留痕、不执行互引", async () => {
		const { targets } = makePrTargets();
		const calls: GhCall[] = [];
		const gh = fakeGh({}, calls);
		const failSecond: GhRunner = async (args, cwd, timeoutMs) => {
			if (args[1] === "create" && args[args.indexOf("--head") + 1] === targets[1]!.branch) {
				throw new Error("gh: could not create pull request: 422 无效请求");
			}
			return gh(args, cwd, timeoutMs);
		};
		const result = await pushAndCreatePrs(targets, BODY, { runGh: failSecond });
		expect(result.ok).toBe(false);
		expect(result.prs).toHaveLength(1);
		expect(result.prs[0]?.repo).toBe("agent-home");
		expect(result.text).toContain("已成功的仓（不回滚）");
		expect(result.text).toContain("could not create pull request");
		expect(calls.filter((call) => call.args[1] === "edit")).toHaveLength(0);
	});

	it("⑥ create 报 already exists → 解析 URL 复用（doc 未落盘时的重试兜底）", async () => {
		const { targets } = makePrTargets();
		const calls: GhCall[] = [];
		const gh = fakeGh({}, calls);
		const alreadyExists: GhRunner = async (args, cwd, timeoutMs) => {
			if (args[1] === "create" && args[args.indexOf("--head") + 1] === targets[0]!.branch) {
				throw new Error(`a pull request for branch "${targets[0]!.branch}" already exists: https://github.com/catlain/agent-home/pull/33`);
			}
			return gh(args, cwd, timeoutMs);
		};
		const result = await pushAndCreatePrs(targets, BODY, { runGh: alreadyExists });
		expect(result.ok).toBe(true);
		expect(result.prs[0]?.url).toBe("https://github.com/catlain/agent-home/pull/33");
		expect(result.prs[0]?.number).toBe(33);
	});

	it("⑥ edit 失败 → ok=false、backfilled=false、prs 全部返回（重试带 existingPrs 只补互引）", async () => {
		const { targets } = makePrTargets();
		const result = await pushAndCreatePrs(targets, BODY, { runGh: fakeGh({ editError: "gh: edit failed: 404" }) });
		expect(result.ok).toBe(false);
		expect(result.backfilled).toBe(false);
		expect(result.prs).toHaveLength(2);
		expect(result.text).toContain("互引回填失败");
	});

	it("⑦ existing open 记录 → 不重复 create（复用 URL）；edit 照常补互引", async () => {
		const { targets } = makePrTargets();
		const existing = [
			{
				repo: "agent-home",
				repoRoot: targets[0]!.repoRoot,
				branch: "workbench/d1-agent",
				phase: "work" as const,
				number: 7,
				url: "https://github.com/catlain/agent-home/pull/7",
				state: "open" as const,
			},
		];
		const calls: GhCall[] = [];
		const result = await pushAndCreatePrs(targets, BODY, { runGh: fakeGh({}, calls) }, existing);
		expect(result.ok).toBe(true);
		expect(result.prs[0]).toMatchObject({ url: existing[0]!.url, number: 7, state: "open" });
		expect(calls.filter((call) => call.args[1] === "create" && call.args.includes(targets[0]!.branch))).toHaveLength(0);
		expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
		expect(result.text).toContain("复用已有 PR");
	});

	it("⑧ 分支 = 默认分支 → 拒绝执行 push（无 push / gh 调用，全文留痕）", async () => {
		const { targets } = makePrTargets();
		const gitCalls: string[] = [];
		const ghCalls: GhCall[] = [];
		const result = await pushAndCreatePrs([{ ...targets[0]!, branch: "master" }], BODY, {
			runGit: fakeGit(gitCalls),
			runGh: fakeGh({}, ghCalls),
		});
		expect(result.ok).toBe(false);
		expect(result.prs).toHaveLength(0);
		expect(result.text).toContain("SHALL NOT push 默认分支");
		expect(gitCalls.filter((line) => line.startsWith("push "))).toHaveLength(0);
		expect(ghCalls).toHaveLength(0);
	});
});
