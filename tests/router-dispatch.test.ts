// router dispatch phase 测试（change durable-router-owner-worker §3b 任务 3.3 / 3.9 / 4.6，批 F）。
// 批 T 任务 6.18（design D17）：结论载体改为 doc.scanSubmission——测试以「已提交」形态注入
//（openRouterHarness scanSubmission 选项 / writeScanSubmission），不再喂回答文本；
// 「不合格提交被拒」的断言面移至 router-submit.test.ts（validateScanSubmission + 工具集成）。
// 断言面对齐 specs/durable-router-orchestration：
// - 「条目四分类与只对『未解决且无对应』派 owner」：四分类结论写回 RouterDoc.classifications、
//   仅 needs_dispatch 且被列入 to_dispatch 者建分派（has_change / resolved 只记结论不派单）
// - 「派哪条由 router 判断」（design D11 修订）：程序只按剩余名额从 to_dispatch 队首取用
// - 「同一 backlog 条目单 owner 与幂等派单」：重复扫描不重派不重投
// - 无本轮 scanSubmission：console.error 留痕、不派单、循环照常推进（出口没交出合格品的显式状态）
// 隔离纪律：MemoryStorage + 手动钟，绝不触碰 ~/.pi/durable/workbench.sqlite。
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";
import { transcriptText } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { writeScanSubmission } from "./support/scan-submission";
import { armRoute, awaitSleepingRound, context, nextRound, openRouterHarness, routerRoute } from "./support/router-harness";

afterEach(() => vi.restoreAllMocks());

describe("router dispatch（durable-router-orchestration §3.3）", () => {
	it("四分类写回 + 只对 to_dispatch 列入的 needs_dispatch 派 owner：anchor 创建即 terminal、任务书带派单理由 / 判定备注 / 条目路径、requestId 落库", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);

		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 四分类结论写回（含理由 note 与轮次；每轮全量覆写，design D3）
		expect(Object.keys(doc?.classifications ?? {}).sort()).toEqual(["a.md", "b.md", "c.md"]);
		expect(doc?.classifications["a.md"]).toMatchObject({ category: "resolved", round: 1 });
		expect(doc?.classifications["b.md"]).toMatchObject({ category: "has_change", change: "durable-x", round: 1 });
		expect(doc?.classifications["c.md"]).toMatchObject({ category: "needs_dispatch", round: 1 });
		// 只对 to_dispatch 列入的 needs_dispatch 建分派：台账仅 c.md
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["c.md"]);
		const record = doc?.dispatches["c.md"];
		expect(record).toMatchObject({ status: "dispatched", round: 1 });
		// per-dispatch background anchor 创建即落 terminal（design D1，22 例同构）
		const anchor = await opened.harness.getTask(record!.anchorTaskId, context);
		expect(anchor?.state.status).toBe("terminal");
		// owner 会话收到任务书：条目标识 + 轮次 + router 的派单理由与判定备注 + 条目绝对路径
		// （假条目两层都不存在 → 给两个候选路径让 owner 核对，design D6 / D11）
		const ownerText = await transcriptText(opened.harness, record!.ownerConversationId);
		expect(ownerText).toContain("【派单 · 第 1 轮】请处理 backlog 条目 c.md。");
		expect(ownerText).toContain("router 派单理由：无人认领且开工条件齐备");
		expect(ownerText).toContain("router 判定备注：无人认领");
		expect(ownerText).toContain("条目文件（用 read 读取）：两层同名或未找到，请核对：");
		expect(ownerText).toContain(join(doc?.cwd ?? "", ".pi", "backlog", "c.md"));
		expect(ownerText).toContain("propose / apply 完成经 report_to_router 请示 router（explore 不设门不请示）");
		// requestId 契约：`router:dispatch:<file>:<round>` 落库；非本轮轮次不存在
		// （storage.submissionByRequest 三参形态：第三参 Context 运行时被 MemoryStorage 忽略）
		const submission = await opened.storage.submissionByRequest(record!.ownerConversationId, "router:dispatch:c.md:1", context);
		expect(submission).toBeDefined();
		const wrongRound = await opened.storage.submissionByRequest(record!.ownerConversationId, "router:dispatch:c.md:2", context);
		expect(wrongRound).toBeUndefined();
		await opened.harness.close(context);
	});

	it("重复扫描不重派不重投：单 owner、会话 id 与派单轮不变、本轮 requestId 不落库", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc1 = await opened.harness.snapshot(RouterDoc, context);
		const ownerBefore = doc1?.dispatches["c.md"]?.ownerConversationId;

		// 第 2 轮同一结论重新提交（sleeping 态写入，round 现取 doc.round = 2），推钟触发
		await writeScanSubmission(opened, firstRoundSubmission());
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);

		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 单 owner：台账仍只有 c.md 一条、会话 id 不变、round 保持派单轮（无第二个 owner、无重派）
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["c.md"]);
		const record = doc?.dispatches["c.md"];
		expect(record?.ownerConversationId).toBe(ownerBefore);
		expect(record).toMatchObject({ status: "dispatched", round: 1 });
		// classifications 每轮全量覆写（本轮 round=2 覆盖结论），分派台账不变
		expect(doc?.classifications["c.md"]).toMatchObject({ category: "needs_dispatch", round: 2 });
		// 第二轮未重投任务书（幂等，requestId 去重边界=同一轮）
		const reDispatch = await opened.storage.submissionByRequest(record!.ownerConversationId, "router:dispatch:c.md:2", context);
		expect(reDispatch).toBeUndefined();
		const ownerText = await transcriptText(opened.harness, record!.ownerConversationId);
		expect(ownerText.split("【派单 · 第 1 轮】").length - 1).toBe(1);
		await opened.harness.close(context);
	});

	it("无本轮 scanSubmission：console.error 留痕、不派单（classifications/dispatches 均空），循环照常推进", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const opened = await openRouterHarness();
		armRoute(opened, routerRoute("本轮扫描完成，未发现需要派单的条目。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 出口没交出合格品（design D17）：控制台显式可见 + 台账为空
		expect(errorSpy).toHaveBeenCalledWith("[router] 第 1 轮：router 未提交合格的扫描结论（doc 无本轮 scanSubmission），本轮不派单");
		expect(doc?.classifications).toEqual({});
		expect(doc?.dispatches).toEqual({});
		// 循环未被卡死：不注入提交再推一轮（第 2 轮）——同样留痕（口径带本轮轮次）、循环照常进 sleeping
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		expect(errorSpy).toHaveBeenCalledWith("[router] 第 2 轮：router 未提交合格的扫描结论（doc 无本轮 scanSubmission），本轮不派单");
		await opened.harness.close(context);
	});
});
