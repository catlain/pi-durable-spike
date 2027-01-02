// 门禁口径模块测试 · 门禁红 / 超时（change durable-pr-review-gate 任务 3.2；四路判定断言面在
// router-pr-gate.test.ts——shepherd 200 行阈值按 test-file-split-recipe 拆，断言面独立成文）。
// 断言面（design D5 红 = 按拒绝处置口径）：
// - 门禁红返回失败全文（fail.text = 假面预设全文，消费者 close + comment 注明哪条红用）；
// - check_designs_health WARN 非零 → 红（0 ERROR / 0 WARN 口径——脚本退出码只含 ERROR，须解析摘要行）；
// - 超时 / 接缝异常归失败（runner 抛错 → runPrGate 兜底 catch → fail）；
// - 缺对应检出记录 → fail 留痕（无法实跑不能放行）。
// 隔离纪律（任务书硬约束）：门禁进程全走 pr-review-testkit 假面，绝不真实执行 npm / python。
import { afterEach, describe, expect, it } from "vitest";
import { runPrGate } from "../durable-ext/router-pr-gate";
import { CLUSTER_REL_SEG } from "../durable-ext/paths";
import { setGateRunner } from "../durable-ext/router-pr-gate-seams";
import {
	fakeGateRunner,
	gateWorktree,
	OUTER_REPO_ROOT,
	OUTER_WT_PATH,
	restorePrReviewFakes,
	SPIKE_REPO_ROOT,
	SPIKE_WT_PATH,
	spikePr,
	outerPr,
	type GateCall,
} from "./support/pr-review-testkit";

afterEach(restorePrReviewFakes);

const DISPATCH_ID = "20270101-000000-c1";

describe("runPrGate · 门禁红 / 超时（design D5 红按拒绝处置口径）", () => {
	it("外层仓 doc 门禁红 → fail + 失败全文透传，check_designs_health 不跑", async () => {
		const calls: GateCall[] = [];
		setGateRunner(fakeGateRunner({ calls, ok: false, text: "[static-gates] 3 项失败（阻断模式全文）" }));
		const result = await runPrGate({
			pr: outerPr(),
			files: [`${CLUSTER_REL_SEG}/docs/agent/designs/x.md`],
			worktrees: [gateWorktree(OUTER_REPO_ROOT, OUTER_WT_PATH)],
			dispatchId: DISPATCH_ID,
		});
		expect(result).toEqual({ verdict: "fail", text: "[static-gates] 3 项失败（阻断模式全文）" });
		expect(calls).toHaveLength(1);
	});

	it("check_designs_health WARN 非零 → 红（0 ERROR / 0 WARN 口径——退出码只含 ERROR，须解析摘要行）", async () => {
		setGateRunner(fakeGateRunner({ text: "== 0 ERROR / 2 WARN / 3 INFO ==" }));
		const result = await runPrGate({
			pr: outerPr(),
			files: [`${CLUSTER_REL_SEG}/docs/agent/designs/x.md`],
			worktrees: [gateWorktree(OUTER_REPO_ROOT, OUTER_WT_PATH)],
			dispatchId: DISPATCH_ID,
		});
		expect(result).toEqual({ verdict: "fail", text: expect.stringContaining("0 ERROR / 2 WARN") });
	});

	it("check_designs_health 0 ERROR / 0 WARN → 绿（解析口径阴性对照）", async () => {
		setGateRunner(fakeGateRunner({ text: "== 0 ERROR / 0 WARN / 3 INFO ==" }));
		const result = await runPrGate({
			pr: outerPr(),
			files: [`${CLUSTER_REL_SEG}/docs/agent/designs/x.md`],
			worktrees: [gateWorktree(OUTER_REPO_ROOT, OUTER_WT_PATH)],
			dispatchId: DISPATCH_ID,
		});
		expect(result.verdict).toBe("pass");
	});

	it("超时 / 接缝异常归失败：runner 抛错 → runPrGate 兜底 catch → fail（含错误全文）", async () => {
		setGateRunner(fakeGateRunner({ error: "命令超时被 kill" }));
		const result = await runPrGate({
			pr: spikePr(),
			files: [],
			worktrees: [gateWorktree(SPIKE_REPO_ROOT, SPIKE_WT_PATH)],
			dispatchId: DISPATCH_ID,
		});
		expect(result).toEqual({ verdict: "fail", text: expect.stringContaining("命令超时被 kill") });
	});

	it("缺对应检出记录 → fail 留痕（无法实跑不能放行）", async () => {
		setGateRunner(fakeGateRunner());
		const result = await runPrGate({ pr: spikePr(), files: [], worktrees: [], dispatchId: DISPATCH_ID });
		expect(result).toEqual({ verdict: "fail", text: expect.stringContaining("缺 pi-durable-spike 的检出记录") });
	});
});
