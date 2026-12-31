// dispatch / gate 相位 worktree 接线测试（change durable-router-pr-gate 批 B：任务 2.3 / 2.4 / 2.5，
// design D2 / D3 / D4 / D11；originDefaultBranch 回退见 worktree-default-branch.test.ts）。
// 随批测试清单：① dispatch 建立成功 → worktrees[] 入记录 + owner cwd = 检出簇根 + builder 以 dispatch-id 调用；
// ② 建立失败 → 不建 owner、留痕、不投任务书，下一轮重试成功；③ workbench env 回调按会话 cwd、未配置回落
// （源码锚点 + Agent.cwd 读取面）；④ gate 兜底：请示文本命中岛名且缺检出 → 补建 + 请示输入附加 + 记录落盘；
// 未命中 / 已有检出 → 不动作。
// 隔离纪律（任务书硬约束）：worktree 建立面一律假实现（夹具默认注入 + 用例显式覆盖），不落盘、不碰真实仓。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchOwnerCwd, setDispatchWorktreeBuilder } from "../durable-ext/dispatch-worktree";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "../durable-ext/router-doc";
import { makeRoute, ownerReport, OWNER_HOLD, transcriptText } from "./support/owner-harness";
import { firstRoundSubmission, singleNeedsDispatchSubmission } from "./support/scan-fixtures";
import { writeScanSubmission } from "./support/scan-submission";
import { armRoute, awaitSleepingRound, context, nextRound, openRouterHarness, routerRoute } from "./support/router-harness";
import { fakeDispatchWorktreeBuilder } from "./support/worktree-testkit";

afterEach(() => {
	setDispatchWorktreeBuilder(undefined); // 恢复生产建立面（下一个夹具 open 会再注入假实现）
	vi.restoreAllMocks();
});

const ISLAND_RECORD = { repoRoot: "/fake/cluster/pi-backlog", path: "/fake/worktrees/workbench-c/git/github.com/catlain/pi-backlog", branch: "workbench/c-pi-backlog" };

describe("dispatch 相位 worktree 接线（批 B 任务 2.3，design D2 / D4 / D11）", () => {
	it("① 建立成功：builder 以 dispatch-id 调用、worktrees[] 与分派记录同落、owner cwd = 检出簇根、router cwd 校回扫描根", async () => {
		const calls: string[] = [];
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ calls, worktrees: [ISLAND_RECORD] }));
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches["c.md"];
		expect(record).toMatchObject({ status: "dispatched" });
		// 建立在 commit 外先行完成：builder 以 dispatch-id（file 去 .md）调用
		expect(calls).toEqual(["c"]);
		// worktrees[] 与分派记录同一 commit 写入（strict JSON 条件展开后原样落盘）
		expect(record?.worktrees).toEqual([ISLAND_RECORD]);
		// owner cwd = per-dispatch 检出簇根（design D4：簇内相对路径与主检出口径逐字一致）
		const owner = await opened.harness.conversation(record!.ownerConversationId, context);
		expect((await owner!.agent(context)).cwd).toBe(dispatchOwnerCwd("c.md"));
		// router 会话 cwd = 扫描根（批 D §3.6：gate 相位开头无条件校回 doc.cwd ?? DEFAULT_ROUTER_CWD；
		// 本用例未注入 cwd，校回后 = DEFAULT_ROUTER_CWD = 簇根，workbench env 回调据此建执行环境）
		const router = await opened.harness.conversation(opened.conversationId, context);
		expect((await router!.agent(context)).cwd).toBe(DEFAULT_ROUTER_CWD);
		await opened.harness.close(context);
	});

	it("② 建立失败：不建 owner、console.error 留痕、不投任务书；下一轮重试成功派单（复用判据幂等口径）", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ ok: false }));
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 本轮不派单：无 owner 会话（不建 owner、任务书无从投递），留痕可见
		expect((await opened.harness.snapshot(RouterDoc, context))?.dispatches).toEqual({});
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("建 worktree 检出失败"));
		// 下一轮重试（真实实现下复用判据跳过已建成仓——批 A 用例覆盖）：成功派单
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder());
		await writeScanSubmission(opened, firstRoundSubmission());
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect((await opened.harness.snapshot(RouterDoc, context))?.dispatches["c.md"]).toMatchObject({ status: "dispatched", round: 2 });
		await opened.harness.close(context);
	});
});

describe("workbench env 回调（批 B 任务 2.4，design D4）", () => {
	it("③ env 按会话 agent cwd 建执行环境、未配置回落 WORKDIR=CLUSTER_ROOT（源码锚点 + Agent.cwd 读取面）", () => {
		// workbench.ts 是启动期入口（顶层 await），单测以源码锚点锁定 env 回调形态；
		// 「按会话 cwd / 未配置回落」的运行时面由用例 ① 的 owner（=检出簇根）与 router（undefined）断言承接。
		const source = readFileSync(join(import.meta.dirname, "..", "workbench.ts"), "utf-8");
		expect(source).toContain("env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? WORKDIR })");
	});
});

describe("gate 相位补建兜底（批 B 任务 2.5，design D3）", () => {
	it("④a 请示文本命中岛名且无该岛检出 → 补建、请示输入附「已补建检出：<仓>」、记录落盘", async () => {
		const gateCalls: string[] = [];
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(singleNeedsDispatchSubmission("c.md")) });
		// 派单阶段默认假实现（外层仓形态记录，basename ≠ 岛名 → pi-backlog 判缺）
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 回报前切换建立面：gate 兜底走它（记录调用、返回岛仓检出）
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ calls: gateCalls, worktrees: [ISLAND_RECORD] }));
		await ownerReport(opened, "c.md", { status: "blocked", summary: "卡在依赖安装", question: "pi-backlog 的依赖怎么装？" }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		// 兜底触发：以 dispatch-id 补建
		expect(gateCalls).toEqual(["c"]);
		// 请示输入附加「已补建检出：<仓>」（router 会话 transcript 的请示条目里）
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("已补建检出：pi-backlog");
		// 补建记录落盘（既有外层记录 + 新增岛记录合并，收口清理消费全集）
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches["c.md"];
		expect(record?.worktrees).toHaveLength(2);
		expect(record?.worktrees).toContainEqual(ISLAND_RECORD);
		await opened.harness.close(context);
	});

	it("④b 未命中岛名 → 兜底不动作（builder 不被调、请示输入无附加）", async () => {
		const gateCalls: string[] = [];
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(singleNeedsDispatchSubmission("c.md")) });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ calls: gateCalls }));
		await ownerReport(opened, "c.md", { status: "blocked", summary: "普通阻塞", question: "这个方向怎么走？" }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(gateCalls).toEqual([]);
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).not.toContain("已补建检出：");
		await opened.harness.close(context);
	});

	it("④c 命中岛名但该岛已有检出 → 兜底不动作（不重复建）", async () => {
		const gateCalls: string[] = [];
		const withIsland = [ISLAND_RECORD];
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(singleNeedsDispatchSubmission("c.md")) });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。"));
		// 派单阶段即返回含 pi-backlog 的记录（basename 命中岛名 → 判不缺）
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ worktrees: withIsland }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder({ calls: gateCalls, worktrees: withIsland }));
		await ownerReport(opened, "c.md", { status: "blocked", summary: "又卡住了", question: "pi-backlog 测试怎么跑？" }, ownerResponse);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(gateCalls).toEqual([]);
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).not.toContain("已补建检出：");
		// 既有记录原样保留
		expect((await opened.harness.snapshot(RouterDoc, context))?.dispatches["c.md"]?.worktrees).toEqual(withIsland);
		await opened.harness.close(context);
	});
});
