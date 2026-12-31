// router 会话 agent cwd 测试（change durable-router-pr-gate 批 D §3.6，design D4）。
// 断言面对齐任务书随批测试 ④⑤：
// ④ 阶段命令 cwd：提交 `router:stage`（/opsx-verify）前 router 会话 agent cwd = 该分派检出簇根
//   （stageCommandCwd = dispatchClusterRoot(dispatchIdOf(file))），run 结算后校回扫描根（doc.cwd，测试注入
//   临时目录 = CLUSTER_ROOT 口径）。提交前的中间态用 async faux route 精确观测（FauxResponseFactory 支持
//   Promise 返回）：route 内 await 读 AgentDoc 的时点 = configure（submit 前完成）之后、结算校回之前——
//   此刻读到的 cwd 必为检出簇根。
// ⑤ 崩溃兜底：router cwd 遗留在检出根（模拟上一轮阶段命令后中途崩溃）时，gate 相位开头与入睡前被校回
//   （无条件幂等 configure）——遗留后推进一轮（scan → dispatch → gate → sleeping），终态 = 扫描根。
// 隔离纪律：MemoryStorage + 手动钟 + 临时 cwd；configure 只写 agent doc（不落盘真实路径，无需真实检出存在）；
// publisher 为 openRouterHarness 默认注入的假实现（verify approve → awaiting_merge，不真实 push / gh）。
import { afterEach, describe, expect, it } from "vitest";
import { AgentDoc, configure } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { dispatchIdOf } from "../durable-ext/dispatch-worktree";
import { dispatchClusterRoot } from "../durable-ext/paths";
import { stageCommandCwd } from "../durable-ext/router-cwd";
import { OWNER_HOLD, ownerReport, type OwnerResponseFactory } from "./support/owner-harness";
import { textOf } from "./support/faux-chat";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	nextRound,
	openRouterHarness,
	type RouterOpened,
} from "./support/router-harness";
import { CLASSIFICATIONS_JSON } from "./support/owner-harness";
import { VERIFY_APPROVE, type RulingToolArgs } from "./support/ruling-fixtures";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { APPLY_DONE } from "./support/stage-gate-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

/** router 会话当前 agent cwd（AgentDoc conversation-scope snapshot）。 */
async function routerCwdOf(opened: RouterOpened): Promise<string | undefined> {
	const agent = await opened.harness.snapshot(AgentDoc, opened.conversationId, context);
	return agent?.cwd;
}

/** 测试路由（④ 用例）：扫描回分类 JSON；阶段命令时点内 await 观测 agent cwd 后回 verify 裁决（submit_ruling）；
 * owner 任务书回 ownerResponse.current（与 ownerReport 共享同一对象）；其余回确认文本。 */
function cwdRoute(
	opened: RouterOpened,
	ownerResponse: { current: OwnerResponseFactory },
	verify: { current: RulingToolArgs | string },
	seenAtCommand: (string | undefined)[],
): FauxResponseStep {
	return async (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("轮扫描")) return fauxAssistantMessage(CLASSIFICATIONS_JSON);
		if (text?.includes("【阶段命令")) {
			// route 执行时点 = configure（submit 前完成）之后、结算校回之前：cwd 必为检出簇根
			seenAtCommand.push(await routerCwdOf(opened));
			const step = verify.current;
			if (typeof step === "string") return fauxAssistantMessage(step);
			return fauxAssistantMessage([fauxToolCall("submit_ruling", step as never)], { stopReason: "toolUse" });
		}
		if (text?.includes("派单")) return ownerResponse.current(request);
		return fauxAssistantMessage("收到。");
	};
}

describe("router 会话 agent cwd（批 D §3.6，design D4）", () => {
	it("④ 阶段命令前 configure 到检出簇根、run 结算后校回扫描根（route 内观测提交前中间态）", async () => {
		const cwd = tempDir("durable-stage-cwd-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const expectedStageCwd = stageCommandCwd("c.md");
		expect(expectedStageCwd).toBe(dispatchClusterRoot(dispatchIdOf("c.md")));
		const ownerResponse = { current: OWNER_HOLD };
		const verify = { current: VERIFY_APPROVE() };
		const seenAtCommand: (string | undefined)[] = [];
		armRoute(opened, cwdRoute(opened, ownerResponse, verify, seenAtCommand));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", APPLY_DONE, ownerResponse);
		// 结算后（下一轮 sleeping）：校回扫描根（doc.cwd = 临时目录 = CLUSTER_ROOT 口径）；verify approve →
		// publisher（夹具假实现）成功 → awaiting_merge
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({ status: "awaiting_merge" });
		expect(await routerCwdOf(opened)).toBe(cwd);
		// 提交前中间态被 route 观测到（configure 生效且结算前未校回）
		expect(seenAtCommand.length).toBeGreaterThan(0);
		expect(seenAtCommand.every((seen) => seen === expectedStageCwd)).toBe(true);
		await opened.harness.close(context);
	});

	it("⑤ 崩溃兜底：router cwd 遗留在检出根时，gate 相位开头与入睡前校回扫描根（幂等）", async () => {
		const cwd = tempDir("durable-stage-cwd-crash-");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 模拟崩溃遗留：上一轮阶段命令 run 后中途崩溃，cwd 留在检出根（不存在的路径——configure 只写字符串）
		const leaked = dispatchClusterRoot("20990101-000000-zz");
		await opened.harness.commit(async (tx) => {
			await configure(tx, opened.conversationId, { cwd: leaked });
		}, context);
		expect(await routerCwdOf(opened)).toBe(leaked);
		// 推钟触发第 3 轮（无在途请示/信号：scan → dispatch → gate → sleeping）——gate 相位开头校回 +
		// 入睡前校回都执行；轮转里 scan 无本轮应答、dispatch 无 scanSubmission 不派单（留痕跳过）
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(await routerCwdOf(opened)).toBe(cwd);
		// 幂等：再推进一轮仍为扫描根（无条件 configure 不产生漂移）
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		expect(await routerCwdOf(opened)).toBe(cwd);
		await opened.harness.close(context);
	});
});
