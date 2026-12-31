// done 门专项测试（change durable-router-owner-worker 批 R1 任务 6.10，design D15 ④⑤；批 T 任务 6.20 改造，
// design D17：完成检查结论经 submit_ruling 提交、validateRuling 校验——done 的 approve 缺 commit 在工具层
// 被拒（doc 不写、相位留痕），「approve 未附提交计划」不再到达相位；相位只处理工具校验合格的裁决）。
// 断言面：
// - reject：理由投回 owner（含「再次回报 done」指引）、分派保持 awaiting_gate（与普通请示 reject 回
//   dispatched 不同——owner 补正后对同一请示链再次回报，reportSeq 递增）；处置后 ruling 清空（note 留痕）；
// - approve 缺提交计划：submit_ruling 工具拒绝（「提交被拒绝」+ commit 缺失错误、doc 不写）→ 相位
//   console.error 留痕、分派保持 awaiting_gate、投回文案不再出现（reroute 只服务提交执行失败）；
// - 提交失败（文件不在任何 git 仓内 → 仓定位失败）：失败输出全文投回 router 会话、分派保持
//   awaiting_gate、commit 计划与失败结果留痕；下一周期轮转重试 → 收口（closed 后 ruling 清空）。
// approve + 提交成功的完整收口（含核销）见 router-close.test.ts 集成段。
// 隔离纪律：MemoryStorage + 手动钟 + 临时目录；owner 回报走两步法（ownerReport / requestOnce）。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRoute, OWNER_HOLD, requestOnce, transcriptText } from "./support/owner-harness";
import { DONE_APPROVE_NO_COMMIT, doneApproveWithCommit, rulingReject } from "./support/ruling-fixtures";
import { makeGitBacklogEntry } from "./support/git-fixture";
import { firstRoundSubmission } from "./support/scan-fixtures";
import {
	armRoute,
	context,
	dispatchOf,
	openRouterHarness,
	runRoundsUntil,
} from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

/** 临时目录登记（实现单源 tests/support/temp-dir-testkit.ts，afterEach 统一清理；Windows 杀软延迟删除带重试）。 */
const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(() => {
	cleanupTempDirs();
	vi.restoreAllMocks();
});

describe("done 完成检查（批 R1 任务 6.10，design D15 ④⑤）", () => {
	it("reject：理由投回 owner（含再次回报 done 指引）、分派保持 awaiting_gate（不回 dispatched）；ruling 处置后清空", async () => {
		const cwd = tempDir("durable-done-reject-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(opened, { status: "done", summary: "已修复" }, { current: rulingReject(1) });
		expect(record).toMatchObject({
			status: "awaiting_gate",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			gate: { kind: "done", summary: "已修复" },
			note: "tasks.md 缺测试任务，先补齐再请示。",
		});
		expect(record?.ruling).toBeUndefined();
		// 裁决投 owner（requestId router:ruling:<file>:<seq>），文案是 done 专用（再次回报 done，不是「对同一阶段请示」）
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeDefined();
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("【router 裁决 · 打回】");
		expect(ownerText).toContain("再次经 report_to_router（status=done）回报完成检查");
		// router 会话收到的是完成检查输入（不是阶段请示）
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("【完成检查 · 第 2 轮】");
		void entryPath;
		await opened.harness.close(context);
	});

	it("approve 缺提交计划：submit_ruling 工具拒绝（doc 不写）、相位 console.error 留痕、分派保持 awaiting_gate", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const cwd = tempDir("durable-done-nocommit-");
		makeGitBacklogEntry(cwd, "c.md");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(opened, { status: "done", summary: "已修复" }, { current: DONE_APPROVE_NO_COMMIT(1) });
		expect(record).toMatchObject({ status: "awaiting_gate", reportSeq: 1, gateAttemptedSeq: 1 });
		expect(record?.ruling).toBeUndefined();
		// 工具层拒绝：相位无裁决可消费 → console.error 留痕；「approve 未附提交计划」的 reroute 文案不再出现
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("router 未提交合格裁决"));
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:commit-failed:c.md:1:2", context)).toBeUndefined();
		// owner 未收到任何投回（approve 不投 owner——程序直接执行；工具拒绝也不投）
		await opened.harness.close(context);
	});

	it("提交失败（文件不在 git 仓内 → 仓定位失败）：输出全文投回 router 会话、commit 计划与失败结果留痕、分派保持 awaiting_gate；下一周期轮转重试（新 requestId）", async () => {
		const cwd = tempDir("durable-done-fail-");
		// cwd 不是 git 仓：提交计划指向仓外文件 → rev-parse --show-toplevel 失败 → 按提交失败处置
		const artifact = join(cwd, "product.txt");
		writeFileSync(artifact, "产物内容\n", "utf-8");
		const opened = await openRouterHarness({ cwd, scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(
			opened,
			{ status: "done", summary: "已修复" },
			{ current: doneApproveWithCommit([artifact]) },
		);
		expect(record).toMatchObject({ status: "awaiting_gate", reportSeq: 1, gateAttemptedSeq: 1 });
		// commit 计划与失败结果留痕（strict JSON 只写有值键：result 含失败原因）
		expect(record?.commit).toMatchObject({ files: [artifact], message: "test: 快速修复落地" });
		expect(record?.commit?.result).toContain("定位文件所在仓失败");
		// 失败输出全文投回 router 会话
		const reroute = await opened.storage.submissionByRequest(opened.conversationId, "router:commit-failed:c.md:1:2", context);
		expect(reroute).toBeDefined();
		const routerText = await transcriptText(opened.harness, opened.conversationId);
		expect(routerText).toContain("定位文件所在仓失败");
		// 下一周期轮转重试：同一请示 seq 的裁决请求带新轮次（不被去重拿回旧结论）——路由切到合法提交计划 → 收口
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const ownerResponse = { current: OWNER_HOLD };
		armRoute(opened, makeRoute(ownerResponse, "收到。", { current: doneApproveWithCommit([entryPath]) }));
		await runRoundsUntil(opened.harness, opened.taskId, async () => (await dispatchOf(opened, "c.md"))?.status === "closed");
		const closed = await dispatchOf(opened, "c.md");
		expect(closed).toMatchObject({ status: "closed" });
		// 收口后 ruling 清空（design D17：防陈旧裁决被重放）；提交留痕仍在
		expect(closed?.ruling).toBeUndefined();
		expect(closed?.commit?.result).toContain("快速修复落地");
		await opened.harness.close(context);
	});
});
