// router gate 相位唤醒路径测试（change durable-router-owner-worker 任务 3.10，design D13 ② / ③；
// 批 R2 任务 6.11：#1 为 stage_done(propose) 阶段命令（requestId `router:stage:…`），#2 为 blocked 通用裁决
// （requestId `router:gate:…`）——两种形态在同一轮转内前后脚覆盖）。
// 断言面对齐 specs/durable-router-orchestration「阶段请示闭环」：
// - 「请示落在 router 运行期」：GateRequest 信号只存 memo、不唤醒运行中的任务；router 回睡时 signals 列出
//   尚未尝试裁决的请示 key，残留 memo 立即唤醒 → gate 裁决新请示；
// - 「裁决在途被新请示超越」：commit 内按 seq 复核前置状态，不把旧裁决写到已变化的分派上；#2 的信号落在
//   router 运行期（memo 不唤醒）→ 入睡前复核发现尚未裁决的请示 → 不睡、同一轮转折回 gate 再过一遍；
// - 「条目收口后重派」：请示序号跨派单单调延续——上一派单的信号键已被消费，复用会撞 memo（再投 duplicate、
//   再列被 checkSleep 拒绝），新 owner 的首次请示必须落在新键上才能立即唤醒。
// 手段：faux 路由可异步（FauxResponseFactory 返回 Promise）——第一次裁决 run 停住，模拟 router 忙于裁决 #1 时
// owner 又发请示 #2。隔离纪律：MemoryStorage + 手动钟；请示经 owner 的 report_to_router 真实写侧（两步法）。
import { afterEach, describe, expect, it } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./support/faux-chat";
import { CLASSIFICATIONS_JSON, makeRoute, OWNER_HOLD, ownerReport, requestOnce } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { writeScanSubmission } from "./support/scan-submission";
import { doneApproveWithCommit } from "./support/ruling-fixtures";
import { makeGitBacklogEntry } from "./support/git-fixture";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	nextRound,
	openRouterHarness,
	rulingApprove,
	rulingReject,
} from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

const PROPOSE_DONE = {
	status: "stage_done",
	stage: "propose",
	summary: "四件套已起草",
	artifacts: ["openspec/changes/x/proposal.md"],
};

/** 临时目录登记（done 收口用例的临时 git cwd；实现单源 tests/support/temp-dir-testkit.ts，afterEach 统一清理）。 */
const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

/** 可手动放行的 Promise（让裁决 run 停住）。 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("router gate 相位：请示落在 router 运行期（design D13 ② / ③）", () => {
	it("裁决 #1 在途时请示 #2 到达：#1 不写回已前进的分派；入睡前复核折回 gate，同一轮转裁决 #2", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const ownerResponse = { current: OWNER_HOLD };
		const rulingEntered = deferred();
		const releaseRuling = deferred();
		let holdFirstRuling = true;
		const route: FauxResponseStep = (request) => {
			const last = [...request.messages].reverse().find((message) => message.role !== "system");
			if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
			const text = textOf(last as { role: string; content: unknown } | undefined);
			if (text?.includes("轮扫描")) return fauxAssistantMessage(CLASSIFICATIONS_JSON);
			if (text?.includes("【阶段命令")) {
				// 第一次裁决 run 停住（router 忙于审 #1 的 change）；之后的阶段命令立即回打回（submit_ruling 工具调用，design D17）
				if (!holdFirstRuling) {
					return fauxAssistantMessage([fauxToolCall("submit_ruling", rulingReject(2) as never)], { stopReason: "toolUse" });
				}
				holdFirstRuling = false;
				rulingEntered.resolve();
				// #1 的放行仍按 seq=1 提交——此时分派已前进到 #2，工具按 seq 校验拒绝（不写回已变化的分派）
				return releaseRuling.promise.then(() =>
					fauxAssistantMessage([fauxToolCall("submit_ruling", rulingApprove(1) as never)], { stopReason: "toolUse" }),
				);
			}
			if (text?.includes("向你请示")) {
				return fauxAssistantMessage([fauxToolCall("submit_ruling", rulingReject(2) as never)], { stopReason: "toolUse" });
			}
			if (text?.includes("派单")) return ownerResponse.current(request);
			return fauxAssistantMessage("收到。");
		};
		armRoute(opened, route);
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await ownerReport(opened, "c.md", PROPOSE_DONE, ownerResponse);
		// #1 的裁决 run 已进入并停住：router 常驻任务正忙
		await rulingEntered.promise;
		// 裁决在途时 owner 又发一次请示（#2，阻塞）：router 正在运行，信号只落 memo、不唤醒
		await ownerReport(
			opened,
			"c.md",
			{ status: "blocked", summary: "依赖缺失", question: "改用哪种 worker？" },
			ownerResponse,
		);
		expect((await dispatchOf(opened, "c.md"))?.reportSeq).toBe(2);
		releaseRuling.resolve();
		// #1 的放行不写回已前进到 #2 的分派；入睡前复核发现 #2 尚未裁决 → 折回 gate，同一轮转（第 2 轮）裁决 #2
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({
			status: "dispatched",
			reportSeq: 2,
			gateAttemptedSeq: 2,
			gate: { kind: "blocked", summary: "依赖缺失" },
			note: "tasks.md 缺测试任务，先补齐再请示。",
		});
		// #1 的放行被工具按 seq 拒绝、#2 的 reject 处置后清空（design D17）
		expect(record?.ruling).toBeUndefined();
		// 两次提交是两个 run（requestId 带请示序号与阶段）：#1 阶段命令、#2 通用裁决
		for (const requestId of ["router:stage:c.md:1:propose:2", "router:gate:c.md:2:2"]) {
			expect(await opened.storage.submissionByRequest(opened.conversationId, requestId, context)).toBeDefined();
		}
		await opened.harness.close(context);
	});

	it("条目收口后重派：新 owner 的请示序号跨派单延续，首次请示即唤醒（信号键不撞上一派单已消费的 memo）", async () => {
		const cwd = tempDir("durable-wake-redispatch-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		// 第一任 owner 回报 done → 完成检查 approve + 程序提交 → closed（请示序号停在 1，信号键 c.md#1 已被消费）
		const { record: closed } = await requestOnce(
			opened,
			{ status: "done", summary: "已修复" },
			{ current: doneApproveWithCommit([entryPath]) },
		);
		expect(closed).toMatchObject({ status: "closed", reportSeq: 1 });
		// 下一周期：分类仍把 c.md 列进 to_dispatch → 名额空出，重派新 owner；请示序号从 1 延续
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。", { current: rulingApprove(2) }));
		// 下一轮派单需要本轮提交（6.18 design D17）：sleeping 态写入，round 现取 doc.round = 下轮轮次
		await writeScanSubmission(opened, firstRoundSubmission());
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		const redispatched = await dispatchOf(opened, "c.md");
		expect(redispatched).toMatchObject({ status: "dispatched", reportSeq: 1 });
		expect(redispatched?.ownerConversationId).not.toBe(closed?.ownerConversationId);
		// 新 owner 首次请示 = #2：入睡前已预接 c.md#2 → 立即唤醒，gate 以阶段命令裁决（requestId 带轮次），裁决投新 owner
		await ownerReport(opened, "c.md", PROPOSE_DONE, ownerResponse);
		expect((await awaitSleepingRound(opened.harness, opened.taskId, 5)).round).toBe(5);
		expect(await dispatchOf(opened, "c.md")).toMatchObject({
			status: "dispatched",
			reportSeq: 2,
			gateAttemptedSeq: 2,
			note: "四件套齐全，可以进入下一阶段。",
		});
		expect((await dispatchOf(opened, "c.md"))?.ruling).toBeUndefined();
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:stage:c.md:2:propose:4", context)).toBeDefined();
		const ownerId = redispatched!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:2", context)).toBeDefined();
		await opened.harness.close(context);
	});
});
