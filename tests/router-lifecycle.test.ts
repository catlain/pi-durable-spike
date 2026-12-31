// 场景 3「requestId 带轮次去重」与场景 4「每轮 reset 后从状态 doc 恢复」测试
// （change durable-router-owner-worker 任务 5.3，批 I）。
// 断言面对齐：
// - 场景 3（spec durable-router-orchestration §3.3）：同轮重放的 requestId 去重语义面——
//   已知 requestId 的重放 submit 返回首次提交（id 一致、状态沿用）、不写第二条任务书。
//   盘点结论：轮次 requestId 落库 / 跨轮不重投 / advance 换轮次 / relay requestId 已由
//   tests/router-dispatch.test.ts 与 tests/router-relay.test.ts 覆盖，仅「同轮重放返回首次提交」为缺口。
// - 场景 4（spec durable-router-orchestration「每轮 reset 清零上下文」）：pi.reset 条目每轮一条、
//   下一轮 active context 不含上一轮条目、跨轮台账从状态 doc 读回（会话上下文不承载跨轮事实，
//   design D10）。盘点结论：worker 侧 reset 与 doc.round 同步已有用例，router 会话每轮 reset
//   的 active context 清零面为缺口。
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { describe, expect, it } from "vitest";
import { ResetEntry } from "@earendil-works/pi-durable";
import { RouterDoc } from "../durable-ext/router-doc";
import {
	awaitSleepingRound,
	armRoute,
	context,
	nextRound,
	openRouterHarness,
	routerRoute,
} from "./support/router-harness";
import { CLASSIFICATIONS_JSON, transcriptText } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";

/** 第一轮复核应答（空 decisions：无下一步动作，维持 dispatched）。 */
const REVIEW_EMPTY = '{"decisions": []}';

describe("场景 3 requestId 同轮重放去重（durable-router-orchestration §3.3）", () => {
	it("崩溃重放不产生双投递：已知 requestId 的重放 submit 返回首次提交、不写第二条任务书", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const record = doc?.dispatches["c.md"]!;
		const first = await opened.storage.submissionByRequest(record.ownerConversationId, "router:dispatch:c.md:1", context);
		expect(first).toBeDefined();

		// 崩溃重放形态：同一轮以同一 requestId 对同一 owner 会话重投（去重按 conversation 作用域）
		const owner = await opened.harness.conversation(record.ownerConversationId, context);
		const replay = await owner!.submit(
			{
				type: "input",
				content: "【派单 · 第 1 轮】请处理 backlog 条目 c.md。（重放投递）",
				requestId: "router:dispatch:c.md:1",
				whenBusy: "followUp",
			},
			context,
		);
		const settled = await replay.wait(context);
		// 返回即首次提交：submission id 一致、状态沿用首次（已 done）
		const after = await opened.storage.submissionByRequest(record.ownerConversationId, "router:dispatch:c.md:1", context);
		expect(after?.id).toBe(replay.id);
		expect(settled.status).toBe("done");
		// 不写第二条投递：任务书在 owner transcript 恰一条，重放文本未入 transcript
		const ownerText = await transcriptText(opened.harness, record.ownerConversationId);
		expect(ownerText.split("【派单 · 第 1 轮】").length - 1).toBe(1);
		expect(ownerText).not.toContain("（重放投递）");
		await opened.harness.close(context);
	});
});

describe("场景 4 每轮 reset 清零上下文（durable-router-orchestration「每轮 reset 清零上下文」）", () => {
	it("pi.reset 每轮一条、下一轮 active context 不含上一轮条目、台账从状态 doc 读回", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON, REVIEW_EMPTY));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc1 = await opened.harness.snapshot(RouterDoc, context);
		const ownerId = doc1?.dispatches["c.md"]?.ownerConversationId;
		const router = await opened.harness.conversation(opened.conversationId, context);
		// 第 1 轮结算后：pi.reset 条目已落库（每轮一条）
		const page1 = await router!.entries({}, 200, undefined, context);
		const resets1 = page1.items.filter((entry) => (entry as { kind?: string }).kind === ResetEntry.kind);
		expect(resets1.length).toBe(1);

		// 推进第 2 轮：active context 从 pi.reset 的 head 起算
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const page2 = await router!.entries({}, 200, undefined, context);
		const resets2 = page2.items.filter((entry) => (entry as { kind?: string }).kind === ResetEntry.kind);
		expect(resets2.length).toBe(2);
		const view = await router!.context(context);
		const contextText = view.entries
			.map((entry) => {
				const message = (entry as { model?: readonly { content?: unknown }[] }).model?.[0];
				if (message === undefined) return "";
				return typeof message.content === "string" ? message.content : "";
			})
			.join("\n");
// 断言时点 = 第 2 轮结算后、第 3 轮开始前：pi.reset#2 已落位，active context 只含本轮 handoff，
		// 上一轮（第 1/2 轮）全部条目仅留 raw history 不可见于模型上下文（每轮结算后清零的终态语义）
		expect(contextText).toContain("进入新一轮扫描");
		expect(contextText).not.toContain("第 1 轮扫描");
		expect(contextText).not.toContain("第 2 轮扫描");

		// 跨轮状态从状态 doc 读回：上下文清零不丢台账（单 owner、round 同步入 doc，design D8/D10）
		const doc2 = await opened.harness.snapshot(RouterDoc, context);
		expect(Object.keys(doc2?.dispatches ?? {})).toEqual(["c.md"]);
		expect(doc2?.dispatches["c.md"]?.ownerConversationId).toBe(ownerId);
		expect(doc2?.dispatches["c.md"]?.status).toBe("dispatched");
		expect(doc2?.round).toBe(3);
		await opened.harness.close(context);
	});
});
