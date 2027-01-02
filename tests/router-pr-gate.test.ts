// 门禁口径模块测试 · 四路判定（change durable-pr-review-gate 任务 3.2；配套 durable-ext/router-pr-gate.ts；
// 门禁红 / 超时断言面独立成文 router-pr-gate-red.test.ts——shepherd 200 行阈值按 test-file-split-recipe 拆）。
// 断言面（design D5 / spec「PR 审查相位与自动合并」①）：
// - spike 仓：typecheck 绿才跑 test（顺序短路），跑点 = spike worktree 检出；
// - 外层仓：files 带 git/github.com/catlain/ 前缀的保护路径命中 → 留人不跑；纯文档两命令顺序
//   （doc_static_checks --paths <剥前缀簇根相对路径> → check_designs_health），cwd = 检出簇根；
// - 其他岛仓：未定义门禁 → 留人。
// 隔离纪律（任务书硬约束）：门禁进程全走 pr-review-testkit 假面，绝不真实执行 npm / python。
import { afterEach, describe, expect, it } from "vitest";
import { runPrGate } from "../durable-ext/router-pr-gate";
import { CLUSTER_REL_SEG } from "../durable-ext/paths";
import { setGateRunner } from "../durable-ext/router-pr-gate-seams";
import {
	fakeGateRunner,
	gateWorktree,
	islandPr,
	OUTER_CLUSTER_ROOT,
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

describe("runPrGate · 四路判定（design D5 分仓口径）", () => {
	it("spike 仓：typecheck 绿才跑 test（顺序短路），跑点 = spike worktree 检出，绿 → pass", async () => {
		const calls: GateCall[] = [];
		setGateRunner(fakeGateRunner({ calls, text: "stdout-ok" }));
		const result = await runPrGate({
			pr: spikePr(),
			files: [],
			worktrees: [gateWorktree(SPIKE_REPO_ROOT, SPIKE_WT_PATH)],
			dispatchId: "20270101-000000-c1",
		});
		expect(result.verdict).toBe("pass");
		expect(calls).toEqual([
			{ command: "npm", args: "run typecheck", cwd: SPIKE_WT_PATH },
			{ command: "npm", args: "test", cwd: SPIKE_WT_PATH },
		]);
	});

	it("spike 仓：typecheck 红 → 短路不跑 test，verdict fail + 失败全文", async () => {
		const calls: GateCall[] = [];
		setGateRunner(fakeGateRunner({ calls, ok: false, text: "TS2322: 类型错全文" }));
		const result = await runPrGate({
			pr: spikePr(),
			files: [],
			worktrees: [gateWorktree(SPIKE_REPO_ROOT, SPIKE_WT_PATH)],
			dispatchId: "20270101-000000-c1",
		});
		expect(result).toEqual({ verdict: "fail", text: "TS2322: 类型错全文" });
		expect(calls).toEqual([{ command: "npm", args: "run typecheck", cwd: SPIKE_WT_PATH }]);
	});

	it("外层仓：files 带 git/github.com/catlain/ 前缀的保护路径命中 → manual 留人，不跑任何命令", async () => {
		const calls: GateCall[] = [];
		setGateRunner(fakeGateRunner({ calls }));
		const result = await runPrGate({
			pr: outerPr(),
			files: [
				`${CLUSTER_REL_SEG}/docs/agent/adr/0145-merge-authority.md`,
				`${CLUSTER_REL_SEG}/scripts/git-guard/git_commit_guard.py`,
			],
			worktrees: [gateWorktree(OUTER_REPO_ROOT, OUTER_WT_PATH)],
			dispatchId: "20270101-000000-c1",
		});
		expect(result).toEqual({ verdict: "manual", note: expect.stringContaining("保护路径") });
		expect(calls).toEqual([]);
	});

	it("外层仓纯文档：doc_static_checks --paths <剥前缀簇根相对路径> 绿才 check_designs_health，cwd = 检出簇根", async () => {
		const calls: GateCall[] = [];
		setGateRunner(fakeGateRunner({ calls, text: "== 0 ERROR / 0 WARN / 3 INFO ==" }));
		const result = await runPrGate({
			pr: outerPr(),
			files: [
				`${CLUSTER_REL_SEG}/docs/agent/designs/x.md`,
				`${CLUSTER_REL_SEG}/openspec/changes/foo/proposal.md`,
			],
			worktrees: [gateWorktree(OUTER_REPO_ROOT, OUTER_WT_PATH)],
			dispatchId: "20270101-000000-c1",
		});
		expect(result.verdict).toBe("pass");
		expect(calls).toEqual([
			{
				command: "python",
				args: "scripts/opsx-gates/doc_static_checks.py --paths docs/agent/designs/x.md openspec/changes/foo/proposal.md --config openspec/opsx-gates.json",
				cwd: OUTER_CLUSTER_ROOT,
			},
			{ command: "python", args: "scripts/check_designs_health.py", cwd: OUTER_CLUSTER_ROOT },
		]);
	});

	it("其他岛仓：未定义门禁 → manual 留人（note 未定义门禁的仓），不跑任何命令", async () => {
		const calls: GateCall[] = [];
		setGateRunner(fakeGateRunner({ calls }));
		const pr = islandPr();
		const result = await runPrGate({
			pr,
			files: [],
			worktrees: [gateWorktree(pr.repoRoot, "/fake/wt/pi-shepherd")],
			dispatchId: "20270101-000000-c1",
		});
		expect(result).toEqual({ verdict: "manual", note: expect.stringContaining("未定义门禁的仓") });
		expect(calls).toEqual([]);
	});
});
