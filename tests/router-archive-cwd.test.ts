// 归档链路的 router 会话 agent cwd 测试（change durable-router-pr-gate 批 I 任务 8.5 补缺；design D4 / D9）。
// 缺口盘点：批 F 的 router-archive-gate.test.ts ①② 只断言 git/gh 命令 cwd（calls 带 @WT_PATH 后缀 = 外层仓
// worktree 根），未观测「router 会话 agent cwd」——归档命令提交前 configure 到归档检出根（stageCommandCwd =
// dispatchClusterRoot，D9 复用同一 worktree 的簇根子目录）、run 结算后校回扫描根（realignRouterCwd 幂等）
// 的生产接线（router-archive-gate.ts:81-94）缺测试锚。本文件补齐（形态同 router-stage-cwd.test.ts ④ 的
// route 内中间态观测）。
// 断言面：① 归档命令时点（route 内 await 读 AgentDoc）agent cwd = 归档检出簇根；② 结算后（下一轮 sleeping）
// 校回扫描根——runArchiveRound 未注入 doc.cwd → DEFAULT_ROUTER_CWD（= CLUSTER_ROOT 同值口径）；
// ③ 归档链路结果不受 cwd 切换影响（prs[] archive open、仍 awaiting_merge）。
// 隔离纪律：runArchiveRound 单源夹具（假 git/gh/台账，绝不触碰真实 ~/.pi/agent.worktrees）；AgentDoc 的 cwd
// 只写字符串（configure 无 IO），不要求真实检出存在。
import { describe, expect, it } from "vitest";
import { AgentDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { dispatchIdOf } from "../durable-ext/dispatch-worktree";
import { dispatchClusterRoot } from "../durable-ext/paths";
import { DEFAULT_ROUTER_CWD } from "../durable-ext/router-doc";
import { dispatchOf, type RouterOpened } from "./support/router-harness";
import { runArchiveRound } from "./support/archive-gate-testkit";
import { ARCHIVE_APPROVE } from "./support/ruling-fixtures";
import { context } from "./support/pr-reconcile-testkit";

/** router 会话当前 agent cwd（AgentDoc conversation-scope snapshot；形态同 router-stage-cwd.test.ts）。 */
async function routerCwdOf(opened: RouterOpened): Promise<string | undefined> {
	const agent = await opened.harness.snapshot(AgentDoc, opened.conversationId, context);
	return agent?.cwd;
}

describe("归档链路的 router 会话 agent cwd（批 I 任务 8.5 补缺，design D4 / D9）", () => {
	it("归档命令提交前 configure 到归档检出簇根、run 结算后校回扫描根（route 内观测提交前中间态）", async () => {
		// 归档检出簇根 = stageCommandCwd("c.md") = dispatchClusterRoot(dispatchIdOf("c.md"))——D9 复用工作
		// 检出的同一 worktree（簇根子目录），与 git/gh 命令的执行目录（外层仓 worktree 根 @WT_PATH）分层
		const expectedArchiveCwd = dispatchClusterRoot(dispatchIdOf("c.md"));
		const seenAtCommand: (string | undefined)[] = [];
		const { opened } = await runArchiveRound({
			ruling: ARCHIVE_APPROVE(),
			observeCommand: async (o) => {
				// route 执行时点 = configure（submit 前完成）之后、结算校回之前：cwd 必为归档检出簇根
				seenAtCommand.push(await routerCwdOf(o));
			},
		});
		// 提交前中间态被 route 观测到（configure 生效且结算前未校回）
		expect(seenAtCommand.length).toBeGreaterThan(0);
		expect(seenAtCommand.every((seen) => seen === expectedArchiveCwd)).toBe(true);
		// 结算后（第 3 轮 sleeping）：校回扫描根——夹具未注入 doc.cwd → DEFAULT_ROUTER_CWD（幂等 configure 终态）
		expect(await routerCwdOf(opened)).toBe(DEFAULT_ROUTER_CWD);
		// 归档链路结果不受 cwd 切换影响（同 router-archive-gate.test.ts ①② 的核心断言）
		const record = await dispatchOf(opened, "c.md");
		expect(record?.status).toBe("awaiting_merge");
		expect(record?.prs?.find((pr) => pr.phase === "archive")).toMatchObject({ state: "open" });
		expect(record?.ruling).toBeUndefined();
		await opened.harness.close(BACKGROUND_CONTEXT);
	});
});
