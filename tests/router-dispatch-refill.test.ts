// router dispatch 收口后补位 / 重派测试（change durable-router-owner-worker §3 任务 3.7 / 3.9 / 3.10，design D11 / D13 / D15；
// durable-router-pr-gate 批 D §3.4：done approve 改走 PR 门禁不再收口——本文件「closed 释放名额」改为预置
// closed 记录驱动（合并后收口归批 F §5；done 链路的 awaiting_merge 行为见 router-done-gate / router-close 测试））。
// 断言面对齐 specs/durable-router-orchestration「活跃分派数量有上限，派哪条由 router 判断」：
// - 「分派收口后补位」：closed 释放名额 → 后续周期由 router 的 to_dispatch 决定补位对象（a.md 判 resolved 不复派）；
// - 「收口后仍判未解决则重派（受名额约束）」：closed 释放名额 → to_dispatch 队首 a.md 重派、b.md 被名额拦住。
// 时序：轮次号随推进漂移——补位与重派用 runRoundsUntil（条件驱动）断言。
// 隔离纪律：MemoryStorage + 手动钟；预置 closed 记录不触碰真实仓。
// 独立成文件：router-dispatch-cap.test.ts 拆分（shepherd 200 行阈值）；扫描夹具在 support/scan-fixtures.ts。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { RouterDoc } from "../durable-ext/router-doc";

// 本文件断言「上限 1」场景（closed 释放名额后补位一位 / b.md 仍被名额拦住）；默认常量调为 2 后用 vi.mock 钉住 1。
vi.mock("../durable-ext/router-doc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../durable-ext/router-doc")>();
	return { ...actual, MAX_ACTIVE_DISPATCHES: 1 };
});
import { fauxAssistantMessage } from "./support/faux-chat";
import { OWNER_HOLD, makeRoute, transcriptText } from "./support/owner-harness";
import { rulingApprove } from "./support/ruling-fixtures";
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

const { cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

/** owner 收到任务书只回确认文本（不回报，断言时点确定）。 */
const QUIET_OWNER = { current: () => fauxAssistantMessage("收到。") };

/** 预置一条 closed 分派记录（批 D §3.4：closed 只由合并后收口产生——批 F；本文件直接预置驱动补位 / 重派行为）。 */
async function seedClosedDispatch(opened: Awaited<ReturnType<typeof openRouterHarness>>, file: string): Promise<void> {
	await opened.harness.commit(async (tx) => {
		(await tx.doc(RouterDoc)).dispatches[file] = {
			ownerConversationId: 900 as ConversationId,
			anchorTaskId: 900 as TaskId,
			round: 1,
			status: "closed",
			reportSeq: 1,
			note: "已修复",
		};
	}, context);
}

describe("router dispatch 收口后补位与重派（design D11；批 D：closed 预置驱动，done 链路改 awaiting_merge）", () => {
	it("分派收口后补位：closed 释放名额 → 下一周期按 to_dispatch 补位 b.md（a.md 判 resolved 不复派）", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(THREE_NEEDS_DISPATCH_SUBMISSION) });
		const ownerResponse = { current: QUIET_OWNER.current };
		armRoute(opened, makeRoute(ownerResponse, "收到。", { current: rulingApprove() }, { current: THREE_NEEDS_DISPATCH }));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 预置 a.md closed（释放名额；done 链路不再产生 closed，见 router-done-gate.test.ts）
		await seedClosedDispatch(opened, "a.md");
		// 补位对象由收口后第一个周期的 router 提交决定：每轮 sleeping 态重写提交（a.md 已解决）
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
		expect(b?.round).toBeGreaterThanOrEqual(2); // 预置 closed 后无 done 裁决轮次，补位即下一周期（round 2）
		// a.md 记录仍为 closed 且 owner 未被覆写；补位是新建 owner（不复活 a.md 的旧 owner）
		expect(doc?.dispatches["a.md"]).toMatchObject({ status: "closed", ownerConversationId: 900 });
		expect(b?.ownerConversationId).not.toBe(900 as unknown as ConversationId);
		expect(doc?.dispatches["c.md"]).toBeUndefined();
		const bOwnerText = await transcriptText(opened.harness, b!.ownerConversationId);
		expect(bOwnerText).toContain(`【派单 · 第 ${b!.round} 轮】`);
		expect(bOwnerText).toContain("b.md");
		await opened.harness.close(context);
	});

	it("收口后仍判未解决则重派（受名额约束）：closed 释放名额重派 a.md，b.md 同轮被名额拦住", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission(THREE_NEEDS_DISPATCH_SUBMISSION) });
		const ownerResponse = { current: QUIET_OWNER.current };
		// 分类全程「三条全需派」（收口后仍判未解决 = 重派场景，每轮重写提交）；裁决不会被消费（无在途请示）
		armRoute(
			opened,
			makeRoute(
				ownerResponse,
				"收到。",
				{ current: rulingApprove() },
				{ current: THREE_NEEDS_DISPATCH },
			),
		);
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		// 预置 a.md closed（done 链路不再产生 closed，见 router-done-gate.test.ts）
		await seedClosedDispatch(opened, "a.md");
		// a.md 收口后仍被列在 to_dispatch 队首 → 名额空出的下一周期重派（新 owner、新派单轮）
		await runRoundsUntil(opened.harness, opened.taskId, async () => {
			await writeScanSubmission(opened, THREE_NEEDS_DISPATCH_SUBMISSION);
			const a = await dispatchOf(opened, "a.md");
			return a?.status === "dispatched" && (a.round ?? 0) > 1;
		});
		const doc = await opened.harness.snapshot(RouterDoc, context);
		const a = doc?.dispatches["a.md"];
		expect(a).toMatchObject({ status: "dispatched" });
		expect(a?.ownerConversationId).not.toBe(900 as unknown as ConversationId);
		const aOwnerText = await transcriptText(opened.harness, a!.ownerConversationId);
		expect(aOwnerText).toContain(`【派单 · 第 ${a!.round} 轮】`);
		expect(aOwnerText).toContain("a.md");
		// 名额上限仍生效：b.md（to_dispatch 中排 a.md 之后）因名额被 a.md 占用不派
		expect(doc?.dispatches["b.md"]).toBeUndefined();
		await opened.harness.close(context);
	});
});
