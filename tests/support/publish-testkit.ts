// publisher 测试夹具（change durable-router-pr-gate 批 D；同 worktree-testkit.ts 的 fakeDispatchWorktreeBuilder
// 形态——shepherd 200 行阈值单列文件）。
// 隔离纪律（任务书硬约束）：夹具默认注入假 publisher——记录调用、返回夹具 prs，绝不真实 git push、绝不调真实 gh、
// 不触碰真实 ~/.pi/agent.worktrees（openRouterHarness 默认注入；需定制 ok=false / 调用断言的用例 open 后覆盖）。
import type { DispatchPublisher } from "../../durable-ext/gate-publish";
import type { CommitAndPrsInput, CommitAndPrsOptions } from "../../durable-ext/router-commit-prs";
import type { PrOutcome } from "../../durable-ext/router-pr-types";

/** 一次 publisher 调用的记录（断言「提交计划原样交给 publisher」等）。 */
export type PublisherCall = {
	readonly input: CommitAndPrsInput;
	readonly options: CommitAndPrsOptions | undefined;
};

/**
 * 假 publisher：options.calls 收调用序列；ok=false 模拟失败（text = 失败全文，reroute 断言用）；
 * prs 定制返回记录（缺省一条外层仓形态夹具 PR）。真实组合入口（executeCommitAndPrs）的单测已由
 * 批 C 覆盖（router-commit-prs.test.ts），本夹具只服务相位接线测试。
 */
export function fakeDispatchPublisher(
	options: {
		readonly calls?: PublisherCall[];
		readonly ok?: boolean;
		readonly text?: string;
		readonly prs?: readonly PrOutcome[];
	} = {},
): DispatchPublisher {
	return async (input, opts) => {
		options.calls?.push({ input, options: opts });
		if (options.ok === false) {
			return { ok: false, text: options.text ?? "fake publisher 失败（注入）", prs: [] };
		}
		const prs: readonly PrOutcome[] = options.prs ?? [
			{
				repo: "agent",
				repoRoot: "/fake/main-repo",
				branch: "workbench/fake-agent",
				phase: "work",
				url: "https://github.com/catlain/agent-home/pull/11",
				state: "open",
			},
		];
		return { ok: true, text: "提交留痕：\nfake commit ok\nPR 留痕：\nfake pr created", prs: [...prs] };
	};
}
