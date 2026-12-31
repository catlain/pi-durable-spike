// 提交计划执行（change durable-router-owner-worker 批 R1 任务 6.10 ⑤，design D15 ⑤）。
// router 会话裁决 approve 时给出提交计划 commit: { files, message }（只列本条目产物、排除他方在途
// 改动），程序（gate 相位）按计划执行：对每个文件定位所在仓（`git -C <目录> rev-parse --show-toplevel`）
// → 按仓分组 → 每仓一次 `git add -- <pathspec…>` + `git commit -F <msg 文件> -- <pathspec…>`。
// 口径（任务书环境注记 + spec「完成检查通过后提交计划由程序执行」）：
// - 提交计划里的路径先做合法性校验：非绝对路径 / 含 .. 段穿越 / 经 resolve 后不在允许根（缺省
//   ~/.pi/agent：覆盖外层仓与各岛仓）之下 → 拒绝执行，按提交失败处置；
// - commit message 写临时文件（UTF-8）经 -F 传入（shell 无关、多行安全）；执行后删除临时文件；
// - pathspec 用相对仓根的路径（git -C 仓根的口径）；
// - 多仓逐仓执行，任一仓失败即中止并按提交失败返回（已成功的仓如实留在留痕文本里，不回滚——
//   回滚不在设计内）；
// - 经提交守卫钩子（外层仓 .git/hooks/pre-commit 链）；被拦截 / 失败时 stdout+stderr 全文进留痕文本，
//   由调用方（router-done-gate.ts）投回 router 会话重新出计划；
// - 不 push（远端不可逆，push 留给人，design D15 ⑤）；
// - 每个 git 命令带明确超时（COMMIT_TIMEOUT_MS，含 vitest 段的守卫钩子可能很慢），超时归入提交失败。
// 纯进程边界（无 durable API 依赖），临时 git 仓内可独立测试。
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 单个 git 命令的超时（ms；守卫钩子的 vitest 段可能很慢，给足量级；超时归入提交失败）。 */
export const COMMIT_TIMEOUT_MS = 10 * 60 * 1000;

/** 提交计划的程序侧入参（与 GateRuling.commit 同构）。 */
export type CommitPlanInput = {
	readonly files: readonly string[];
	readonly message: string;
};

/** 执行结果：ok=false 时 text 含失败原因与 stdout+stderr 全文（投回 router 会话的素材）。 */
export type CommitExecution = {
	readonly ok: boolean;
	readonly text: string;
};

/** 允许根（缺省 ~/.pi/agent：外层仓 + 各岛仓都在其下）。 */
export function defaultAllowRoot(): string {
	return resolve(homedir(), ".pi", "agent");
}

/** 路径合法性校验：返回拒绝原因，合法返回 undefined（任务 6.10 ⑤：非法计划按提交失败处置）。 */
export function invalidPathReason(path: string, allowRoot: string): string | undefined {
	if (!isAbsolute(path)) return `非绝对路径：${path}`;
	if (path.split(/[\\/]/).includes("..")) return `含 .. 路径段（穿越拒绝）：${path}`;
	const resolved = resolve(path);
	const rel = relative(allowRoot, resolved);
	if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
		return `不在允许根 ${allowRoot} 之下：${path}`;
	}
	return undefined;
}

/** 执行提交计划（按文件所在仓分组逐仓提交；不 push；详见文件头）。 */
export async function executeCommitPlan(
	plan: CommitPlanInput,
	options: { readonly allowRoot?: string; readonly timeoutMs?: number } = {},
): Promise<CommitExecution> {
	const allowRoot = options.allowRoot ?? defaultAllowRoot();
	const timeoutMs = options.timeoutMs ?? COMMIT_TIMEOUT_MS;
	// ① 合法性校验（任一文件非法 → 整份计划拒绝）
	const violations = plan.files.map((file) => invalidPathReason(file, allowRoot)).filter((reason) => reason !== undefined);
	if (violations.length > 0) {
		return { ok: false, text: `提交计划路径非法，已拒绝执行：\n${violations.join("\n")}` };
	}
	if (plan.files.length === 0) {
		return { ok: false, text: "提交计划 files 为空，已拒绝执行。" };
	}
	// ② 仓定位与分组（仓根 = rev-parse --show-toplevel；定位失败按提交失败处置）
	const groups = new Map<string, string[]>();
	for (const file of plan.files) {
		const resolved = resolve(file);
		let root: string;
		try {
			const { stdout } = await git(["rev-parse", "--show-toplevel"], dirname(resolved), timeoutMs);
			root = resolve(stdout.trim());
		} catch (error) {
			return { ok: false, text: `定位文件所在仓失败：${file}\n${describeError(error)}` };
		}
		const rel = relative(root, resolved);
		const existing = groups.get(root);
		if (existing !== undefined) existing.push(rel);
		else groups.set(root, [rel]);
	}
	// ③ 逐仓执行 add + commit（message 经临时文件 -F 传入；任一仓失败即中止、已成功仓如实留痕）
	const msgFile = join(mkdtempSync(join(tmpdir(), "durable-commit-")), "commit-msg.txt");
	writeFileSync(msgFile, plan.message, "utf-8");
	const committed: string[] = [];
	try {
		for (const [root, pathspecs] of groups) {
			try {
				await git(["add", "--", ...pathspecs], root, timeoutMs);
				const { stdout } = await git(["commit", "-F", msgFile, "--", ...pathspecs], root, timeoutMs);
				committed.push(`${root}: ${firstLine(stdout)}`);
			} catch (error) {
				const done = committed.length > 0 ? `已成功提交的仓（不回滚）：\n${committed.join("\n")}\n` : "";
				return {
					ok: false,
					text: `${done}仓 ${root} 提交失败（守卫拦截或 git 出错；全文如下，请据此修正提交计划或裁决 reject）：\n${describeError(error)}`,
				};
			}
		}
	} finally {
		rmSync(dirname(msgFile), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
	return { ok: true, text: committed.join("\n") };
}

/** 单个 git 命令（cwd = 仓根或文件目录；超时后 kill，归入提交失败）。 */
async function git(args: readonly string[], cwd: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync("git", args as string[], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

/** 失败留痕：stdout + stderr 全文（守卫的 guard: 行在 stdout 最前面，全文投回不截断）。 */
function describeError(error: unknown): string {
	if (typeof error === "object" && error !== null) {
		const item = error as { stdout?: unknown; stderr?: unknown; message?: unknown; killed?: unknown };
		const parts = [
			item.stdout && typeof item.stdout === "string" ? item.stdout : "",
			item.stderr && typeof item.stderr === "string" ? item.stderr : "",
			typeof item.message === "string" ? item.message : "",
			item.killed === true ? "（命令超时被终止，按提交失败处置）" : "",
		];
		const text = parts.filter((part) => part !== "").join("\n");
		if (text !== "") return text;
	}
	return error instanceof Error ? error.message : String(error);
}

function firstLine(text: string): string {
	return text.split("\n")[0] ?? "";
}
