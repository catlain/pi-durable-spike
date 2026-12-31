// 提 PR 的执行面定义与结果类型（change durable-router-pr-gate 任务 3.2，design D6；纯类型 + gh 执行面
// 零流程——流程在 router-pr.ts、组合入口在 router-commit-prs.ts、正文纯函数在 router-pr-body.ts，
// shepherd 200 行阈值拆出）。
// 安全隔离（任务书硬约束）：gh 一律经可注入执行面（缺省 execFile gh），测试注入假实现记录调用参数并返回
// 预设 URL / JSON——禁止调用真实 gh。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DefaultBranchOptions, WorktreeGitRunner } from "./worktree-types.ts";

const execFileAsync = promisify(execFile);

/** gh 执行面（可注入：测试注入假实现记录调用参数、返回预设 URL / JSON；缺省 execFile gh）。 */
export type GhRunner = (
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

/** 单个 gh 命令的超时（ms）。 */
export const GH_TIMEOUT_MS = 2 * 60 * 1000;

export function defaultGh(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync("gh", args as string[], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

/** 一个待提 PR 的仓（组合入口从提交结果与检出记录映射；push 与 gh 在 wtPath 执行）。 */
export type PrTarget = {
	/** 提交所在的检出路径（主检出仓 = 仓根自身）。 */
	readonly wtPath: string;
	/** 主检出侧仓根（PrRecord.repoRoot；默认分支解析的锚点）。 */
	readonly repoRoot: string;
	/** 工作分支（workbench/<dispatch-id>-<slug>）。 */
	readonly branch: string;
	/** 仓短名（PrRecord.repo：外层仓 agent / 岛仓岛目录名）。 */
	readonly slug: string;
};

export type PrBodyContext = {
	/** 挂账条目名（backlog 文件名）。 */
	readonly entryName: string;
	/** 分诊 route（quick_fix / change）。 */
	readonly route?: string;
	/** change 名（route = change 时有）。 */
	readonly changeName?: string;
	/** 提交说明全文（标题取首行、正文用全文）。 */
	readonly message: string;
};

export type PushAndCreatePrsOptions = DefaultBranchOptions & {
	/** git 执行面（缺省 defaultGit；push 由此执行）。 */
	readonly runGit?: WorktreeGitRunner;
	/** gh 执行面（缺省 defaultGh；测试必注入假实现）。 */
	readonly runGh?: GhRunner;
	readonly gitTimeoutMs?: number;
	readonly ghTimeoutMs?: number;
	/** PR 阶段（缺省 work；合并后归档链路传 archive——design D9，批 F §5.2）。 */
	readonly phase?: "work" | "archive";
};

/** 单仓 PR 结果（可直接写 DispatchRecord.prs[]；phase = options.phase，缺省 work，归档链路传 archive）。 */
export type PrOutcome = {
	readonly repo: string;
	readonly repoRoot: string;
	readonly branch: string;
	readonly phase: "work" | "archive";
	readonly number?: number;
	readonly url: string;
	readonly state: "open";
};

export type CreatePrsResult = {
	readonly ok: boolean;
	readonly text: string;
	/** 已成功创建 / 复用的 PR（失败仓不进；ok=false 时已成功仓如实返回供调用方留痕）。 */
	readonly prs: PrOutcome[];
	/** 互引回填是否全部完成（PR 全部创建但 edit 失败 → false，重试带 existingPrs 只补互引）。 */
	readonly backfilled: boolean;
};
