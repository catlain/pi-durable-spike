// submit_ruling 工具集成测试（批 T 任务 6.20，design D17 ②；validateRuling 逐规则在 gate-contract.test.ts）。
// 断言面：
// - 合格提交（execute 直调）：doc.dispatches[file].ruling 写入（seq / round = doc.round / submittedAt）→
//   下一轮 gate 相位消费处置（approve 投 owner、分派回 dispatched、处置后清空 ruling）；
// - 不合格提交（execute 直调）：返回「提交被拒绝」+ 具体错误清单、doc 不写；
// - 越权（非 router 会话调用）被拒、doc 不写；
// - seq 不符被拒（拿旧请示的结论提交）：错误给出当前请示序号；修正后重提成功（同轮可多次重提，对应
//   6.18「round 不符被拒 → 同轮修正重提」的请示锚定版）。
// 隔离纪律：MemoryStorage + 手动钟 + faux 路由；分派经真实 owner 写侧（两步回报法），router 对请示输入
// 先回纯文本（不提交裁决）让分派停在 awaiting_gate，供 execute 直调；真实簇根扫描只读。
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RouterDoc } from "../durable-ext/router-doc";
import { submitRuling } from "../durable-ext/router-submit";
import { makeRoute, OWNER_HOLD, ownerReport } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	nextRound,
	openRouterHarness,
	runRoundsUntil,
} from "./support/router-harness";

afterEach(() => {
	// 无临时目录（真实簇根只读），占位对齐 submit 系测试形态
});

/** execute 直调用的最小 api（snapshot / commit 走真 harness；conversationId 可指定供越权用例）。 */
function fakeApi(opened: Awaited<ReturnType<typeof openRouterHarness>>, conversationId?: number): never {
	return {
		snapshot: (doc: never, ctx: never) => opened.harness.snapshot(doc, ctx),
		commit: (fn: never, ctx: never) => opened.harness.commit(fn, ctx),
		now: () => 1234567890,
		conversationId: conversationId ?? opened.conversationId,
		env: undefined,
	} as never;
}

/** 工具返回的可见文本（output 数组拼接）。 */
function textOfResult(result: unknown): string {
	const output = (result as { output?: readonly { type: string; text?: string }[] }).output ?? [];
	return output.map((part) => part.text ?? "").join("");
}

/** 派单 → owner 请示 stage_done(propose) → router 回纯文本不提交裁决 → 分派稳定停在 awaiting_gate。 */
async function dispatchThenHold(opened: Awaited<ReturnType<typeof openRouterHarness>>): Promise<void> {
	const ownerResponse = { current: OWNER_HOLD };
	armRoute(opened, makeRoute(ownerResponse, "收到。", { current: "裁决完成，可以继续。" }));
	await awaitSleepingRound(opened.harness, opened.taskId, 2);
	await ownerReport(
		opened,
		"c.md",
		{ status: "stage_done", stage: "propose", summary: "四件套已起草", artifacts: ["openspec/changes/x/proposal.md"] },
		ownerResponse,
	);
	await awaitSleepingRound(opened.harness, opened.taskId, 3);
}

describe("submit_ruling 工具（批 T 6.20，design D17 ②）", () => {
	it("合格提交 → record.ruling 写入（seq / round / submittedAt）→ 下一轮 gate 相位消费：投 owner、回 dispatched、清空 ruling", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		await dispatchThenHold(opened);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const result = await submitRuling.execute(
			{
				file: "c.md",
				seq: 1,
				decision: "approve",
				reason: "四件套齐全，可以进入下一阶段。",
				next: "进入 apply：派 pv-executor 按 tasks.md 节执行。",
			},
			fakeApi(opened),
			BACKGROUND_CONTEXT,
		);
		expect(textOfResult(result)).toContain("已提交对条目 c.md 请示 #1 的裁决：approve");
		const after = await opened.harness.snapshot(RouterDoc, context);
		const ruling = after?.dispatches["c.md"]?.ruling;
		expect(ruling).toMatchObject({ seq: 1, round: after?.round, decision: "approve" });
		expect(typeof ruling?.submittedAt).toBe("number");
		await opened.harness.close(context);
	});

	it("处置链路：写入的 ruling 在下一轮 gate 相位被消费（approve 投 owner、分派回 dispatched、ruling 清空）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		await dispatchThenHold(opened);
		await submitRuling.execute(
			{ file: "c.md", seq: 1, decision: "approve", reason: "四件套齐全，可以进入下一阶段。", next: "进入 apply。" },
			fakeApi(opened),
			BACKGROUND_CONTEXT,
		);
		// 下一轮：相位读 doc 里的 ruling（faux 仍回纯文本，ruling 来自上一直调写入）
		await nextRound(opened.harness, opened.taskId);
		await runRoundsUntil(opened.harness, opened.taskId, async () => (await dispatchOf(opened, "c.md"))?.status === "dispatched");
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "dispatched", gateAttemptedSeq: 1, note: "四件套齐全，可以进入下一阶段。" });
		expect(record?.ruling).toBeUndefined();
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeDefined();
		await opened.harness.close(context);
	});

	it("不合格提交：文本含「提交被拒绝」与具体错误，doc 不写", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		await dispatchThenHold(opened);
		const result = await submitRuling.execute(
			{ file: "不存在.md", seq: 1, decision: "maybe", reason: "" },
			fakeApi(opened),
			BACKGROUND_CONTEXT,
		);
		const text = textOfResult(result);
		expect(text).toContain("提交被拒绝");
		expect(text).toContain("没有对应的分派记录");
		expect(text).toContain("不在 approve | reject | ask_user 之内");
		expect(text).toContain("reason 缺失");
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.dispatches["不存在.md"]?.ruling).toBeUndefined();
		expect(doc?.dispatches["c.md"]?.ruling).toBeUndefined();
		await opened.harness.close(context);
	});

	it("越权（非 router 会话调用）被拒、doc 不写", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		await dispatchThenHold(opened);
		const result = await submitRuling.execute(
			{ file: "c.md", seq: 1, decision: "approve", reason: "x", next: "y" },
			fakeApi(opened, (opened.conversationId as number) + 999),
			BACKGROUND_CONTEXT,
		);
		expect(textOfResult(result)).toContain("submit_ruling 只供 router 会话使用");
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.dispatches["c.md"]?.ruling).toBeUndefined();
		await opened.harness.close(context);
	});

	it("seq 不符被拒：错误给出当前请示序号；修正后同轮重提成功", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		await dispatchThenHold(opened);
		const args = { file: "c.md", seq: 99, decision: "approve", reason: "拿旧请示的结论提交。", next: "进入 apply。" };
		const rejectText = textOfResult(await submitRuling.execute(args, fakeApi(opened), BACKGROUND_CONTEXT));
		expect(rejectText).toContain("提交被拒绝");
		expect(rejectText).toContain("seq 必须等于当前请示序号 1");
		// 修正 seq 后重提：成功写入
		const okText = textOfResult(
			await submitRuling.execute({ ...args, seq: 1 }, fakeApi(opened), BACKGROUND_CONTEXT),
		);
		expect(okText).toContain("已提交对条目 c.md 请示 #1 的裁决：approve");
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(doc?.dispatches["c.md"]?.ruling).toMatchObject({ seq: 1, decision: "approve" });
		await opened.harness.close(context);
	});
});
