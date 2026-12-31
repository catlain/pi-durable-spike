// router dispatch 活跃分派数量上限测试（change durable-router-owner-worker §3 任务 3.7 / 3.9 / 3.10，design D11 / D15）。
// 断言面对齐 specs/durable-router-orchestration「活跃分派数量有上限，派哪条由 router 判断」：
// - 「达到上限时不派新 owner」：三条 needs_dispatch、上限 1 → 只有 to_dispatch 队首建 owner；
// - 「同轮重放不产生第二个 owner」：镜像 router-lifecycle「崩溃重放不产生双投递」。
// 收口后补位 / 重派用例在 router-dispatch-refill.test.ts（批 R1 拆分，shepherd 200 行阈值）。
// 隔离纪律：MemoryStorage + 手动钟；扫描回答夹具在 support/scan-fixtures.ts。
import { describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";

// 本文件断言「上限 1」场景（三派一只派队首 / 重放不产生第二 owner）；默认常量调为 2 后用 vi.mock 钉住 1
// （产品代码零改动；同 router-gate-multi 钉 2 的先例）。
vi.mock("../durable-ext/router-doc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-doc")>();
	return { ...actual, MAX_ACTIVE_DISPATCHES: 1 };
});
import { fauxAssistantMessage } from "./support/faux-chat";
import { OWNER_HOLD, makeRoute, transcriptText } from "./support/owner-harness";
import { firstRoundSubmission, THREE_NEEDS_DISPATCH, THREE_NEEDS_DISPATCH_SUBMISSION } from "./support/scan-fixtures";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	openRouterHarness,
	rulingApprove,
} from "./support/router-harness";

/** owner 收到任务书只回确认文本（不回报，断言时点确定）。 */
const QUIET_OWNER = { current: () => fauxAssistantMessage("收到。") };

describe("router dispatch 活跃分派上限（durable-router-orchestration「活跃分派数量有上限」，design D11）", () => {
	it("达到上限时不派新 owner：三条 needs_dispatch、上限 1 → 只有 to_dispatch 队首 a.md 建分派", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(THREE_NEEDS_DISPATCH_SUBMISSION) });
		armRoute(opened, makeRoute(QUIET_OWNER, "收到。", { current: rulingApprove() }, { current: THREE_NEEDS_DISPATCH }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);

		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 分类结论三条全写回（名额用尽不吞分类，design D11）
		expect(Object.keys(doc?.classifications ?? {}).sort()).toEqual(["a.md", "b.md", "c.md"]);
		for (const file of ["a.md", "b.md", "c.md"]) {
			expect(doc?.classifications[file]).toMatchObject({ category: "needs_dispatch", round: 1 });
		}
		// 只为 to_dispatch 队首建分派：台账恰 a.md 一条、状态 dispatched、route 随 to_dispatch 带入（design D15 ①）
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["a.md"]);
		const record = doc?.dispatches["a.md"];
		expect(record).toMatchObject({ status: "dispatched", round: 1, route: "quick_fix", triageReason: "单文件可本地验证" });
		// owner 任务书只含 a.md（b / c 未派单，任务书不出现其文件名），并携带分诊 route 与理由（任务 6.9）
		const ownerText = await transcriptText(opened.harness, record!.ownerConversationId);
		expect(ownerText).toContain("【派单 · 第 1 轮】");
		expect(ownerText).toContain("a.md");
		expect(ownerText).toContain("router 分诊：quick_fix");
		expect(ownerText).toContain("分诊理由：单文件可本地验证");
		expect(ownerText).not.toContain("b.md");
		expect(ownerText).not.toContain("c.md");
		await opened.harness.close(context);
	});

	it("同轮重放不产生第二个 owner：同 requestId 重投返回首次提交，分派台账仍单条单 owner", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(THREE_NEEDS_DISPATCH_SUBMISSION) });
		armRoute(opened, makeRoute(QUIET_OWNER, "收到。", { current: rulingApprove() }, { current: THREE_NEEDS_DISPATCH }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const record = (await dispatchOf(opened, "a.md"))!;;
		// 首次任务书已落库
		const first = await opened.storage.submissionByRequest(record.ownerConversationId, "router:dispatch:a.md:1", context);
		expect(first).toBeDefined();

		// 崩溃重放形态（镜像 router-lifecycle.test.ts）：同一轮以同一 requestId 对同一 owner 重投
		const owner = await opened.harness.conversation(record.ownerConversationId, context);
		const replay = await owner!.submit(
			{
				type: "input",
				content: "【派单 · 第 1 轮】请处理 backlog 条目 a.md。（重放投递）",
				requestId: "router:dispatch:a.md:1",
				whenBusy: "followUp",
			},
			context,
		);
		const settled = await replay.wait(context);
		// 去重返回首次提交：submission id 一致、状态沿用首次（已 done）
		const after = await opened.storage.submissionByRequest(record.ownerConversationId, "router:dispatch:a.md:1", context);
		expect(after?.id).toBe(replay.id);
		expect(settled.status).toBe("done");
		// 不写第二条投递：任务书在 owner transcript 恰一条，重放文本未入 transcript
		const ownerText = await transcriptText(opened.harness, record.ownerConversationId);
		expect(ownerText.split("【派单 · 第 1 轮】").length - 1).toBe(1);
		expect(ownerText).not.toContain("（重放投递）");
		// 上限判断面：同轮 dispatched 记录计入活跃数 → 台账仍单条单 owner、b / c 无分派记录
		const doc2 = await opened.harness.snapshot(RouterDoc, context);
		expect(Object.keys(doc2?.dispatches ?? {})).toEqual(["a.md"]);
		expect(doc2?.dispatches["a.md"]?.ownerConversationId).toBe(record.ownerConversationId);
		expect(doc2?.dispatches["b.md"]).toBeUndefined();
		expect(doc2?.dispatches["c.md"]).toBeUndefined();
		await opened.harness.close(context);
	});
});
