// gate 相位「多条请示逐条裁决」测试（change durable-router-owner-worker 任务 3.10，design D6 / D13；
// 批 R2 任务 6.11：stage_done(propose) 走阶段命令触发——requestId `router:stage:<file>:<seq>:<stage>:<round>`）。
// 断言面：两条活跃分派同时处于 awaiting_gate → 一次提前唤醒的轮转内逐条提交阶段命令并等结算（requestId
// 各带条目与请示序号、同一轮次），裁决各写回各的分派、各投各的 owner（不串台），回睡时 signals 为两条
// 分派各预接「下一次请示」的键。
// 构造方式：MAX_ACTIVE_DISPATCHES 常量初值 1（design D11：不建配置项），单条目同一时刻至多一条未裁决请示，
// 「多条」须两条活跃分派——本文件用 vi.mock 把该常量覆盖为 2（只作用于本测试文件，产品代码零改动）。
// 隔离纪律：MemoryStorage + 手动钟 + faux 路由；请示经两步回报法（owner-harness.ts）。
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./support/faux-chat";
import { OWNER_HOLD, ownerReport } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	openRouterHarness,
	rulingApprove,
	rulingReject,
} from "./support/router-harness";

vi.mock("../durable-ext/router-doc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-doc")>();
	return { ...actual, MAX_ACTIVE_DISPATCHES: 2 };
});

/** 可手动放行的 Promise（让 a 的裁决 run 停住，保证 b 的请示落在 router 运行期）。 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** 第一轮扫描的提交形态（6.18 design D17）：a.md / b.md 都 needs_dispatch 且都入选 to_dispatch（名额 2 → 两条都派）。 */
const TWO_DISPATCH_SUBMISSION = firstRoundSubmission({
	classifications: [
		{ file: "a.md", category: "needs_dispatch", note: "无人认领" },
		{ file: "b.md", category: "needs_dispatch", note: "无人认领" },
	],
	toDispatch: [
		{ file: "a.md", reason: "开工条件齐备", route: "quick_fix", triageReason: "单文件可本地验证" },
		{ file: "b.md", reason: "不与在途工作冲突", route: "change", triageReason: "涉及跨文件协调" },
	],
});

describe("gate 相位：多条请示逐条裁决（任务 3.10）", () => {
	it("两条分派同时请示：同一轮转内逐条提交阶段命令并裁决（a 放行 / b 打回），各写回各的分派、各投各的 owner", async () => {
		const opened = await openRouterHarness({ scanSubmission: TWO_DISPATCH_SUBMISSION });
		const ownerResponse = { current: OWNER_HOLD };
		const rulingEntered = deferred();
		const releaseRuling = deferred();
		// a 的裁决 run 先停住（模拟 router 忙于审 a 的 change 时 b 也来请示）、放行后回放行；b 回打回——
		// 裁决若串台（写回错的分派 / 投错的 owner）断言即红
		const route: FauxResponseStep = (request) => {
			const last = [...request.messages].reverse().find((message) => message.role !== "system");
			if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
			const text = textOf(last as { role: string; content: unknown } | undefined);
			if (text?.includes("轮扫描")) return fauxAssistantMessage("结论已提交。");
			if (text?.includes("【阶段命令")) {
				// 裁决经 submit_ruling 工具提交（design D17）：a 回放行、b 回打回——串台断言即红
				if (text.includes("b.md")) {
					return fauxAssistantMessage([fauxToolCall("submit_ruling", rulingReject(1, "b.md") as never)], { stopReason: "toolUse" });
				}
				rulingEntered.resolve();
				return releaseRuling.promise.then(() => {
					return fauxAssistantMessage([fauxToolCall("submit_ruling", rulingApprove(1, "a.md") as never)], { stopReason: "toolUse" });
				});
			}
			if (text?.includes("派单")) return ownerResponse.current(request);
			return fauxAssistantMessage("收到。");
		};
		armRoute(opened, route);
		const before = await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const a = await dispatchOf(opened, "a.md");
		const b = await dispatchOf(opened, "b.md");
		expect(a?.status).toBe("dispatched");
		expect(b?.status).toBe("dispatched");
		expect(a?.ownerConversationId).not.toBe(b?.ownerConversationId);
		// 派单轮入睡前为两条分派各预接首次请示的键（任一 owner 首次请示即唤醒）
		expect(before.signals).toEqual(
			expect.arrayContaining([
				{ signal: "workbench.gate-request", key: "a.md#1@2" },
				{ signal: "workbench.gate-request", key: "b.md#1@2" },
			]),
		);

		// a 请示 → 信号唤醒 router → gate 提交 a 的阶段命令（run 停住，router 正忙）；此时 b 再请示：信号落在
		// router 运行期，只落 memo；放行 a 的裁决后，入睡前复核发现 b 尚未裁决 → 不睡、同一轮转折回 gate 裁决 b
		await ownerReport(
			opened,
			"a.md",
			{ status: "stage_done", stage: "propose", summary: "a 四件套已起草", artifacts: ["openspec/changes/a/proposal.md"] },
			ownerResponse,
		);
		await rulingEntered.promise;
		await ownerReport(
			opened,
			"b.md",
			{ status: "stage_done", stage: "propose", summary: "b 四件套已起草", artifacts: ["openspec/changes/b/proposal.md"] },
			ownerResponse,
		);
		releaseRuling.resolve();
		const after = await awaitSleepingRound(opened.harness, opened.taskId, 3);

		const ruledA = await dispatchOf(opened, "a.md");
		const ruledB = await dispatchOf(opened, "b.md");
		expect(ruledA).toMatchObject({
			status: "dispatched",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			gate: { kind: "stage_done", stage: "propose", summary: "a 四件套已起草" },
			note: "四件套齐全，可以进入下一阶段。",
		});
		expect(ruledB).toMatchObject({
			status: "dispatched",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			gate: { kind: "stage_done", stage: "propose", summary: "b 四件套已起草" },
			note: "tasks.md 缺测试任务，先补齐再请示。",
		});
		// 各自处置完成清空待处置裁决（design D17：不串台由 note / 投递断言把关）
		expect(ruledA?.ruling).toBeUndefined();
		expect(ruledB?.ruling).toBeUndefined();
		// 阶段命令各提交一次（requestId = 条目 + 请示序号 + 阶段 + 轮次）；裁决 input 各投各的 owner
		for (const [file, record] of [
			["a.md", ruledA],
			["b.md", ruledB],
		] as const) {
			expect(await opened.storage.submissionByRequest(opened.conversationId, `router:stage:${file}:1:propose:2`, context)).toBeDefined();
			expect(await opened.storage.submissionByRequest(record!.ownerConversationId, `router:ruling:${file}:1`, context)).toBeDefined();
		}
		expect(await opened.storage.submissionByRequest(ruledA!.ownerConversationId, "router:ruling:b.md:1", context)).toBeUndefined();
		expect(await opened.storage.submissionByRequest(ruledB!.ownerConversationId, "router:ruling:a.md:1", context)).toBeUndefined();
		// 回睡：周期不被请示打乱（until = 原定下一轮扫描时刻），并为两条分派各预接「下一次请示」的键（新代数）
		expect(after.until).toBe(before.until);
		expect(after.signals).toEqual(
			expect.arrayContaining([
				{ signal: "workbench.gate-request", key: "a.md#2@3" },
				{ signal: "workbench.gate-request", key: "b.md#2@3" },
			]),
		);
		await opened.harness.close(context);
	});
});
