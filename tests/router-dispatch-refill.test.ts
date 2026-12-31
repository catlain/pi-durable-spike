// router dispatch 收口后补位 / 重派测试（change durable-router-owner-worker §3 任务 3.7 / 3.9 / 3.10，design D11 / D13 / D15）。
// 断言面对齐 specs/durable-router-orchestration「活跃分派数量有上限，派哪条由 router 判断」：
// - 「分派收口后补位」：owner 回报 done → 完成检查 approve + 程序提交（批 R1 done 门，design D15 ④）→
//   closed 释放名额 → 后续周期由 router 的 to_dispatch 决定补位对象（a.md 判 resolved 不复派）；
// - 「收口后仍判未解决则重派（受名额约束）」：closed 释放名额 → to_dispatch 队首 a.md 重派、b.md 被名额拦住。
// 时序：done 回报会提前唤醒 router，轮次号随唤醒时点漂移——收口与补位用 runRoundsUntil（条件驱动）断言。
// 隔离纪律：MemoryStorage + 手动钟；done 收口用例的 cwd = 临时 git 仓（提交计划由程序真实执行）。
// 独立成文件：router-dispatch-cap.test.ts 拆分（shepherd 200 行阈值）；扫描夹具在 support/scan-fixtures.ts。
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterDoc } from "../durable-ext/router-doc";

// 本文件断言「上限 1」场景（closed 释放名额后补位一位 / b.md 仍被名额拦住）；默认常量调为 2 后用 vi.mock 钉住 1。
vi.mock("../durable-ext/router-doc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-doc")>();
	return { ...actual, MAX_ACTIVE_DISPATCHES: 1 };
});
import { fauxAssistantMessage } from "./support/faux-chat";
import { OWNER_HOLD, makeRoute, ownerReport, transcriptText } from "./support/owner-harness";
import { doneApproveWithCommit } from "./support/ruling-fixtures";
import { makeGitBacklogEntry } from "./support/git-fixture";
import {
	firstRoundSubmission,
	RESOLVED_SUBMISSION,
	THREE_NEEDS_DISPATCH,
	THREE_NEEDS_DISPATCH_SUBMISSION,
} from "./support/scan-fixtures";
import { writeScanSubmission } from "./support/scan-submission";
import {
	armRoute,
	awaitSleepingRound,
	context,
	dispatchOf,
	openRouterHarness,
	runRoundsUntil,
} from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

/** 临时目录登记（done 收口用例的临时 git cwd；实现单源 tests/support/temp-dir-testkit.ts，afterEach 统一清理）。 */
const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

/** owner 收到任务书只回确认文本（不回报，断言时点确定）。 */
const QUIET_OWNER = { current: () => fauxAssistantMessage("收到。") };

describe("router dispatch 收口后补位与重派（design D11 / 批 R1 done 门 design D15 ④）", () => {
	it("分派收口后补位：owner 回报 done → 完成检查 approve+提交（done 门）→ closed 释放名额 → 下一周期按 to_dispatch 补位 b.md", async () => {
		const cwd = tempDir("durable-refill-");
		const entryPath = makeGitBacklogEntry(cwd, "a.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission(THREE_NEEDS_DISPATCH_SUBMISSION) });
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(
			opened,
			makeRoute(
				ownerResponse,
				"收到。",
				{ current: doneApproveWithCommit([entryPath], undefined, 1, "a.md") },
				{ current: THREE_NEEDS_DISPATCH },
			),
		);
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const aOwner = (await dispatchOf(opened, "a.md"))?.ownerConversationId;
		expect(aOwner).toBeDefined();
		await ownerReport(opened, "a.md", { status: "done", summary: "已修复" }, ownerResponse);
		// 补位对象由收口后第一个周期的 router 提交决定：立即切成「a.md 已解决」（每轮 sleeping 态重写提交）
		ownerResponse.current = QUIET_OWNER.current;
		// done 门：完成检查 approve 附提交计划 → 程序执行提交 → closed（批 R1 任务 6.10）；收口前的中间
		// 轮次无本轮提交、不派单（dispatch 相位留痕跳过）——等 closed 后按新提交补位
		await runRoundsUntil(opened.harness, opened.taskId, async () => {
			await writeScanSubmission(opened, RESOLVED_SUBMISSION);
			return (await dispatchOf(opened, "a.md"))?.status === "closed";
		});
		const closedRecord = await dispatchOf(opened, "a.md");
		expect(closedRecord).toMatchObject({
			reportSeq: 1,
			note: "已修复",
			gate: { kind: "done" },
			ownerConversationId: aOwner,
		});
		// 收口处置完成清空待处置裁决（design D17）；提交留痕仍在
		expect(closedRecord?.ruling).toBeUndefined();
		expect(closedRecord?.commit?.files).toEqual([entryPath]);
		// 后续周期：名额空出，按 router 提交的 to_dispatch 补位 b.md（a.md 判 resolved 不复派，c.md 仍无名额）
		await runRoundsUntil(opened.harness, opened.taskId, async () => {
			await writeScanSubmission(opened, RESOLVED_SUBMISSION);
			return (await dispatchOf(opened, "b.md")) !== undefined;
		});
		const doc = await opened.harness.snapshot(RouterDoc, context);
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["a.md", "b.md"]);
		const b = doc?.dispatches["b.md"];
		expect(b).toMatchObject({ status: "dispatched", route: "change" });
		// 分类结论记录 resolved（每轮全量覆写，design D3）；b.md 的派单轮 = 得出本轮结论的扫描轮
		expect(doc?.classifications["a.md"]).toMatchObject({ category: "resolved" });
		expect(doc?.classifications["b.md"].round).toBe(b?.round);
		expect(b?.round).toBeGreaterThanOrEqual(3);
		// a.md 记录仍为 closed 且 owner 未被覆写；补位是新建 owner（不复活 a.md 的旧 owner）
		expect(doc?.dispatches["a.md"]).toMatchObject({ status: "closed", ownerConversationId: aOwner });
		expect(b?.ownerConversationId).not.toBe(aOwner);
		expect(doc?.dispatches["c.md"]).toBeUndefined();
		const bOwnerText = await transcriptText(opened.harness, b!.ownerConversationId);
		expect(bOwnerText).toContain(`【派单 · 第 ${b!.round} 轮】`);
		expect(bOwnerText).toContain("b.md");
		await opened.harness.close(context);
	});

	it("收口后仍判未解决则重派（受名额约束）：closed 释放名额重派 a.md，b.md 同轮被名额拦住", async () => {
		const cwd = tempDir("durable-redispatch-");
		const entryPath = makeGitBacklogEntry(cwd, "a.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission(THREE_NEEDS_DISPATCH_SUBMISSION) });
		const ownerResponse = { current: OWNER_HOLD };
		// 分类全程「三条全需派」（收口后仍判未解决 = 重派场景，每轮重写提交）；裁决全程 done approve（只有 a.md 的 done 检查会用到）
		armRoute(
			opened,
			makeRoute(
				ownerResponse,
				"收到。",
				{ current: doneApproveWithCommit([entryPath], undefined, 1, "a.md") },
				{ current: THREE_NEEDS_DISPATCH },
			),
		);
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		const aOwner = (await dispatchOf(opened, "a.md"))?.ownerConversationId;
		expect(aOwner).toBeDefined();
		await ownerReport(opened, "a.md", { status: "done", summary: "已修复" }, ownerResponse);
		ownerResponse.current = QUIET_OWNER.current;
		await runRoundsUntil(opened.harness, opened.taskId, async () => {
			await writeScanSubmission(opened, THREE_NEEDS_DISPATCH_SUBMISSION);
			return (await dispatchOf(opened, "a.md"))?.status === "closed";
		});
		// a.md 收口后仍被列在 to_dispatch 队首 → 名额空出的下一周期重派（新 owner、新派单轮）
		await runRoundsUntil(opened.harness, opened.taskId, async () => {
			await writeScanSubmission(opened, THREE_NEEDS_DISPATCH_SUBMISSION);
			const a = await dispatchOf(opened, "a.md");
			return a?.status === "dispatched" && a.round > 1;
		});
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const a = doc?.dispatches["a.md"];
		expect(a).toMatchObject({ status: "dispatched" });
		expect(a?.ownerConversationId).not.toBe(aOwner);
		const aOwnerText = await transcriptText(opened.harness, a!.ownerConversationId);
		expect(aOwnerText).toContain(`【派单 · 第 ${a!.round} 轮】`);
		expect(aOwnerText).toContain("a.md");
		// 名额上限仍生效：b.md（to_dispatch 中排 a.md 之后）因名额被 a.md 占用不派
		expect(doc?.dispatches["b.md"]).toBeUndefined();
		await opened.harness.close(context);
	});
});
