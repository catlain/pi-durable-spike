// 提 PR 流程（change durable-router-pr-gate 任务 3.2，design D6；执行面定义与类型在 router-pr-types.ts、
// 正文纯函数在 router-pr-body.ts、组合入口在 router-commit-prs.ts——shepherd 行数阈值拆分）。
// 流程（pushAndCreatePrs，逐仓口径同 executeCommitPlan——任一仓失败即中止、已成功仓如实随结果返回不回滚）：
// ① SHALL NOT push 默认分支（design D5 / D8：旧「不 push」红线收窄为默认分支）——push 前断言工作分支 ≠
//    origin/<默认分支>（originDefaultBranch 解析），相等即该仓失败；
// ② `git push -u origin <branch>`（在检出目录执行；重推已推分支 = up-to-date，幂等无害）；
// ③ `gh pr create --base <默认分支> --head <branch> --title <提交说明首行> --body-file <模板>`（正文经临时
//    文件传入，UTF-8，避免命令行引号 / 编码问题）；existing 已有该仓该分支 open 记录 → 复用其 URL 跳过
//    create（审查 M6 重试幂等）；create 报 already exists → 从错误全文解析已有 PR URL 复用（doc 未落盘时
//    的重试兜底，防重复 create 死循环）；
// ④ 互引回填（审查 M6）：全部 PR 创建完成后逐张 `gh pr edit <url> --body-file <含兄弟 PR 链接的完整正文>`；
//    edit 失败 → ok=false + backfilled=false（PR 已全在，重试带 existingPrs 只补互引）。
// 失败输出全文留痕（describeError：stdout+stderr 全文）。结果只返回结构化数据，调用方在同一 commit 写回
// DispatchRecord.prs[] 并置 awaiting_merge（Design Note §7「commit 回调内禁 IO」口径）。
// 安全隔离（任务书硬约束）：git push 只对仓配置的 origin（测试注入临时 bare 远端，file 路径）；gh 一律经
// 可注入执行面（缺省 defaultGh），测试注入假实现——禁止对真实远端 push、禁止调用真实 gh。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrBody, firstLineOf, prNumberFromUrl } from "./router-pr-body.ts";
import type { CreatePrsResult, GhRunner, PrBodyContext, PrOutcome, PrTarget, PushAndCreatePrsOptions } from "./router-pr-types.ts";
import { defaultGh, GH_TIMEOUT_MS } from "./router-pr-types.ts";
import type { PrRecord } from "./dispatch-record.ts";
import { defaultGit, describeError, originDefaultBranch, samePath, WORKTREE_TIMEOUT_MS } from "./worktree-git.ts";
import type { WorktreeGitRunner } from "./worktree-types.ts";

export type {
	CreatePrsResult,
	GhRunner,
	PrBodyContext,
	PrOutcome,
	PrTarget,
	PushAndCreatePrsOptions,
} from "./router-pr-types.ts";
export { defaultGh, GH_TIMEOUT_MS };

/**
 * 逐仓 push + 提 PR + 互引回填（口径见文件头）。existing = 已落盘的 open PR 记录（重试幂等：同仓同分支
 * open → 复用 URL 跳过 create）。
 */
export async function pushAndCreatePrs(
	targets: readonly PrTarget[],
	body: PrBodyContext,
	options: PushAndCreatePrsOptions = {},
	existing?: readonly PrRecord[],
): Promise<CreatePrsResult> {
	const runGit: WorktreeGitRunner = options.runGit ?? defaultGit;
	const runGh: GhRunner = options.runGh ?? defaultGh;
	const gitTimeoutMs = options.gitTimeoutMs ?? WORKTREE_TIMEOUT_MS;
	const ghTimeoutMs = options.ghTimeoutMs ?? GH_TIMEOUT_MS;
	// PR 阶段（design D9 批 F：工作链路缺省 work；归档链路传 archive）
	const phase = options.phase ?? "work";
	const prs: PrOutcome[] = [];
	const lines: string[] = [];
	const tmpDir = mkdtempSync(join(tmpdir(), "durable-pr-"));
	try {
		for (const [index, target] of targets.entries()) {
			try {
				// ① SHALL NOT push 默认分支（design D5 / D8）
				const defaultBranch = await originDefaultBranch(runGit, target.repoRoot, gitTimeoutMs, options);
				if (target.branch === defaultBranch) {
					throw new Error(
						`分支「${target.branch}」是仓 ${target.repoRoot} 的默认分支——SHALL NOT push 默认分支（design D5 / D8），拒绝执行 push 与提 PR。`,
					);
				}
				// ② push（幂等：已推过 = up-to-date 无害）
				await runGit(["push", "-u", "origin", target.branch], target.wtPath, gitTimeoutMs);
				// ③ createPr（existing open 复用；already exists 兜底解析）
				const reused = existing?.find(
					(pr) => samePath(pr.repoRoot, target.repoRoot) && pr.branch === target.branch && pr.state === "open",
				);
				const url =
					reused?.url !== undefined
						? reused.url
						: await createPrOne(runGh, target, defaultBranch, body, join(tmpDir, `create-${index}.md`), ghTimeoutMs);
				const number = prNumberFromUrl(url);
				prs.push({
					repo: target.slug,
					repoRoot: target.repoRoot,
					branch: target.branch,
					phase,
					...(number !== undefined ? { number } : {}),
					url,
					state: "open",
				});
				lines.push(
					`${target.repoRoot}: ${reused !== undefined ? "复用已有 PR（重试幂等，不重复 create）" : "已创建 PR"} ${url}`,
				);
			} catch (error) {
				const done = prs.length > 0 ? `已成功的仓（不回滚）：\n${lines.join("\n")}\n` : "";
				return {
					ok: false,
					text: `${done}仓 ${target.repoRoot} push / 提 PR 失败（全文如下）：\n${describeError(error)}`,
					prs,
					backfilled: false,
				};
			}
		}
		// ④ 互引回填（审查 M6）：全部 PR 就绪后逐张写含兄弟链接的完整正文
		for (const [index, pr] of prs.entries()) {
			try {
				const siblings = prs.filter((other) => other !== pr).map((other) => `[${other.repo}](${other.url})`);
				const bodyFile = join(tmpDir, `edit-${index}.md`);
				writeFileSync(bodyFile, buildPrBody({ ...body, siblingLinks: siblings }), "utf-8");
				await runGh(["pr", "edit", pr.url, "--body-file", bodyFile], targets[index]?.wtPath ?? ".", ghTimeoutMs);
			} catch (error) {
				return {
					ok: false,
					text: `PR 已全部创建（${prs.map((p) => p.url).join("、")}），但互引回填失败（重试时带 existingPrs 只补互引）：\n${describeError(error)}`,
					prs,
					backfilled: false,
				};
			}
		}
		return { ok: true, text: lines.join("\n"), prs, backfilled: true };
	} finally {
		rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}

/** 单仓 gh pr create（正文模板经临时文件 --body-file；成功输出取 PR URL；already exists 兜底复用）。 */
async function createPrOne(
	runGh: GhRunner,
	target: PrTarget,
	defaultBranch: string,
	body: PrBodyContext,
	bodyFile: string,
	ghTimeoutMs: number,
): Promise<string> {
	writeFileSync(bodyFile, buildPrBody({ ...body, siblingLinks: [] }), "utf-8");
	let url = "";
	try {
		const { stdout } = await runGh(
			["pr", "create", "--base", defaultBranch, "--head", target.branch, "--title", firstLineOf(body.message), "--body-file", bodyFile],
			target.wtPath,
			ghTimeoutMs,
		);
		url = stdout.split("\n").map((line) => line.trim()).find((line) => /^https?:\/\//.test(line)) ?? "";
	} catch (error) {
		const text = describeError(error);
		const match = /https?:\/\/\S+\/pull\/\d+/.exec(text);
		if (!text.includes("already exists") || match === null) throw error;
		url = match[0];
	}
	if (url === "") throw new Error(`gh pr create 执行完但输出无 PR URL（仓 ${target.repoRoot}）`);
	return url;
}
