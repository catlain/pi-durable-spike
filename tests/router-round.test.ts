// router 轮次同步与周期纪律测试（change durable-router-owner-worker：design D8 / D13 ⑤）。
// - 方案补齐项（design D8 round 计数入状态 doc）：每轮 sleeping 时 doc.round === checkpoint.round；
//   循环未启用（enabled=false）的骨架 sleeping 同样同步；
// - 「router 应答请示而非主动巡视」（design D13 ⑤，取代定时盲复核）：dispatched 的 owner 跨多轮无新输入，
//   router 会话没有裁决 / 复核输入——router 只在 owner 给了新事实（请示）时才做判断。
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { afterEach, describe, expect, it } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { CLASSIFICATIONS_JSON, transcriptText } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	dispatchOnce,
	nextRound,
	openRouterHarness,
	routerRoute,
} from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

// 4.9.1（review B2 / M6）：显式传临时 cwd 隔离——四态筛选后 dispatched 分派会进 reconcileOneDispatch →
// readEntryStatus(cwd, "c.md")；不传 cwd 则缺省 DEFAULT_ROUTER_CWD（真簇根），用例就依赖「真簇根恰好
// 无此条目」的假绿。临时目录无 .pi/backlog/ → readEntryStatus undefined（不触发已清偿收口）。
const { tempDir, cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

describe("router 轮次同步（design D8 round 计数入状态 doc）", () => {
	it("每轮 sleeping 时 doc.round === checkpoint.round", async () => {
		const opened = await openRouterHarness();
		armRoute(opened, routerRoute(CLASSIFICATIONS_JSON));
		const second = await awaitSleepingRound(opened.harness, opened.taskId, 2);
		expect(second.round).toBe(2);
		expect((await opened.harness.snapshot(RouterDoc, context))?.round).toBe(second.round);
		await nextRound(opened.harness, opened.taskId);
		const third = await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect((await opened.harness.snapshot(RouterDoc, context))?.round).toBe(third.round);
		await opened.harness.close(context);
	});

	it("循环未启用（enabled=false）的骨架 sleeping 同样同步 doc.round", async () => {
		const opened = await openRouterHarness({ autoStart: false });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		expect((await opened.harness.snapshot(RouterDoc, context))?.round).toBe(2);
		await opened.harness.close(context);
	});
});

describe("router 应答请示而非主动巡视（design D13 ⑤）", () => {
	it("dispatched 的 owner 跨多轮无新输入：无裁决 / 推进输入，router 会话没有裁决输入", async () => {
		const opened = await openRouterHarness({ cwd: tempDir("durable-round-cwd-"), scanSubmission: firstRoundSubmission() });
		const record = await dispatchOnce(opened, CLASSIFICATIONS_JSON);
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 4);

		const after = await dispatchOf(opened, "c.md");
		expect(after).toMatchObject({ status: "dispatched", ownerConversationId: record?.ownerConversationId });
		expect(after?.reportSeq).toBeUndefined();
		expect(after?.ruling).toBeUndefined();
		// owner 只收到过一次任务书，没有任何裁决或用户答复转交
		const ownerId = record!.ownerConversationId;
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText.split("【派单 · 第 1 轮】").length - 1).toBe(1);
		expect(ownerText).not.toContain("router 裁决");
		expect(ownerText).not.toContain("用户答复转交");
		// router 会话跑了三轮扫描，但没有向它提交过任何阶段请示（裁决输入）
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("【第 3 轮扫描】");
		expect(routerText).not.toContain("向你请示");
		await opened.harness.close(context);
	});
});
