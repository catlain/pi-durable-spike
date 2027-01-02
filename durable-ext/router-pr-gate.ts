// PR 审查相位的门禁实跑口径（change durable-pr-review-gate 任务 3.2，design D5）：按 PrRecord.repo
// 分仓三分支判定 + 经 runGateProcess 接缝实跑。纯判定 + 调 runner——路径派生全零 IO（CLUSTER_REL_SEG
// 同风格），跑点 = PR 对应 WorktreeRecord.path（外层仓那条按 samePath(wt.path, dispatchWorktreeRoot)
// 派生比对先例，router-archive-gate.ts:112 形态）；显式不注入 SKIP_TESTS（design D5：分派提交链路对
// worktree 检出一律注入 SKIP_TESTS=1 补 coverage 债，程序侧实跑正是补缺口，注入即失真）。
// 判定口径（design D5 / spec「PR 审查相位与自动合并」①）：
// 1. repo = pi-durable-spike → 该 spike worktree 检出 npm run typecheck 绿才 npm test（&& 短路语义 =
//    顺序两调）；
// 2. repo = 外层仓（OUTER_REPO_SLUG）→ files 剥簇根前缀（CLUSTER_REL_SEG）得簇根相对路径——任一匹配
//    scripts/git-guard/ 或 docs/agent/adr/ 前缀 → 不跑不合留人（D2 第 3 条，review.verdict = manual 的
//    留人源之一）；否则纯文档 → doc_static_checks.py（退出码口径，blocking 模式失败即非零）绿才
//    check_designs_health.py（0 ERROR / 0 WARN 口径——脚本退出码只含 ERROR，WARN 须解析摘要行）；
// 3. 其他岛仓 → 本 change 不定义其门禁，按留人处理（note「未定义门禁的仓」）。
// 门禁红 → verdict fail + text = 失败全文（消费者按拒绝处置 close + comment 注明哪条红）；超时 / 接缝
// 异常归失败（realGateRunner 内部消化 + 本模块兜底 catch——gate 永不抛）。命令前缀 python（现库惯例，
// design D5）；npm 命令字面照 design（Windows 下 npm.cmd 解析由真机实跑批 D2 验证，本批单元测试全走假面）。
import { resolve } from "node:path";
import type { PrRecord, WorktreeRecord } from "./dispatch-record.ts";
import { CLUSTER_REL_SEG, OUTER_REPO_SLUG, dispatchWorktreeRoot } from "./paths.ts";
import { runGateProcess } from "./router-pr-gate-seams.ts";
import { describeError, samePath } from "./worktree-git.ts";

/** spike 仓短名（design D5 分支 1：PrRecord.repo = 岛目录名）。 */
const SPIKE_REPO = "pi-durable-spike";

/** 保护路径前缀（design D2 第 3 条 / D5 分支 2：涉任一前缀 → 不跑不合留人；簇根相对路径形态）。 */
const PROTECTED_PREFIXES = ["scripts/git-guard/", "docs/agent/adr/"] as const;

/** 门禁三态：pass = 绿可进审查；fail = 红（text = 失败全文，按拒绝处置）；manual = 留人（note 文案）。 */
export type PrGateResult =
	| { readonly verdict: "pass"; readonly text: string }
	| { readonly verdict: "fail"; readonly text: string }
	| { readonly verdict: "manual"; readonly note: string };

/** 门禁输入：PR 记录 + PR 变更文件（仓根相对路径，gh pr view --json files 的 path 集合）+ 检出记录。 */
export type PrGateInput = {
	readonly pr: PrRecord;
	/** PR 变更文件清单（仓根相对路径；spike 仓判定不消费，外层仓剥簇根前缀后判定）。 */
	readonly files: readonly string[];
	/** 分派名下的检出记录（跑点来源；缺对应记录 = 无法实跑，fail 留痕——不能无检出放行）。 */
	readonly worktrees?: readonly WorktreeRecord[];
	/** 分派 id（外层仓那条检出记录的 path 比对键——samePath 先例形态）。 */
	readonly dispatchId: string;
};

/** 外层仓检出内同构定位簇根（resolve(wtPath, …CLUSTER_REL_SEG)，与主检出 CLUSTER_ROOT 相对位置一致）。 */
function checkoutClusterRoot(wtPath: string): string {
	return resolve(wtPath, ...CLUSTER_REL_SEG.split("/"));
}

/** files 统一 POSIX 斜杠后剥簇根前缀得簇根相对路径（剥不出前缀的外层仓根散件不进 doc 门禁面）。 */
function stripClusterPrefix(files: readonly string[]): string[] {
	const prefix = `${CLUSTER_REL_SEG}/`;
	return files
		.map((f) => f.replaceAll("\\", "/"))
		.filter((f) => f.startsWith(prefix))
		.map((f) => f.slice(prefix.length));
}

/** check_designs_health.py 摘要行解析（0 ERROR / 0 WARN 口径；摘要行缺失按红——保守）。 */
function zeroErrorZeroWarn(text: string): boolean {
	const match = /==\s*(\d+) ERROR \/ (\d+) WARN/.exec(text);
	if (!match) return false;
	return match[1] === "0" && match[2] === "0";
}

/** 单命令执行（接缝异常兜底 catch 归失败——gate 永不抛，消费者免 try/catch）。 */
async function runGateCommand(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<{ ok: boolean; text: string }> {
	try {
		return await runGateProcess(command, args, cwd);
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
}

/** PR 对应的检出记录：外层仓按 wt.path = dispatchWorktreeRoot(dispatchId) 比对（先例形态）；仓按 repoRoot。 */
function findWorktree(input: PrGateInput): WorktreeRecord | undefined {
	if (input.pr.repo === OUTER_REPO_SLUG) {
		return input.worktrees?.find((wt) => samePath(wt.path, dispatchWorktreeRoot(input.dispatchId)));
	}
	return input.worktrees?.find((wt) => samePath(wt.repoRoot, input.pr.repoRoot));
}

/** 门禁实跑（design D5 三分支；对外只暴露本函数——判定 + 跑全走接缝，测试经假面注入）。 */
export async function runPrGate(input: PrGateInput): Promise<PrGateResult> {
	const wt = findWorktree(input);
	if (!wt) {
		return { verdict: "fail", text: `门禁无法实跑：缺 ${input.pr.repo} 的检出记录（WorktreeRecord）` };
	}
	if (input.pr.repo === SPIKE_REPO) {
		const typecheck = await runGateCommand("npm", ["run", "typecheck"], wt.path);
		if (!typecheck.ok) return { verdict: "fail", text: typecheck.text };
		const test = await runGateCommand("npm", ["test"], wt.path);
		return test.ok ? { verdict: "pass", text: `${typecheck.text}\n${test.text}` } : { verdict: "fail", text: test.text };
	}
	if (input.pr.repo === OUTER_REPO_SLUG) {
		const clusterRelFiles = stripClusterPrefix(input.files);
		if (clusterRelFiles.some((f) => PROTECTED_PREFIXES.some((p) => f.startsWith(p)))) {
			return { verdict: "manual", note: "涉保护路径（scripts/git-guard/ 或 docs/agent/adr/）——不跑不合留人" };
		}
		if (clusterRelFiles.length === 0) {
			return { verdict: "pass", text: "无簇内变更文件——纯文档门禁无检查对象" };
		}
		const root = checkoutClusterRoot(wt.path);
		const docCheck = await runGateCommand(
			"python",
			["scripts/opsx-gates/doc_static_checks.py", "--paths", ...clusterRelFiles, "--config", "openspec/opsx-gates.json"],
			root,
		);
		if (!docCheck.ok) return { verdict: "fail", text: docCheck.text };
		const health = await runGateCommand("python", ["scripts/check_designs_health.py"], root);
		if (!health.ok || !zeroErrorZeroWarn(health.text)) {
			return { verdict: "fail", text: health.text };
		}
		return { verdict: "pass", text: `${docCheck.text}\n${health.text}` };
	}
	return { verdict: "manual", note: `未定义门禁的仓（${input.pr.repo}）——留人` };
}
