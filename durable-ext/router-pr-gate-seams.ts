// 门禁实跑接缝（change durable-pr-review-gate 任务 3.1，design D5；shepherd 200 行阈值从
// router-pr-seams.ts 拆出——先例：router-pr-seams.ts 本身从 router-pr-reconcile.ts 拆出、
// 每链路接缝一文件）。execFile 形态先例 realLedgerRegistrar：timeout / windowsHide /
// maxBuffer 8MB / try-catch 返回 { ok, text }；门禁红时 text = 失败全文（describeError 已含
// stdout + stderr + message——消费者 close + comment 用全文）。合并执行接缝（setMergeGh /
// setMergeGit，design D9）仍在 router-pr-seams.ts——design 字面落位。
// 安全隔离：测试经 pr-review-testkit 假面注入，绝不真跑 npm / python（真机实跑归批 D2）。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describeError } from "./worktree-git.ts";

const execFileAsync = promisify(execFile);

/** 门禁进程执行面（可注入：测试注入假实现记录入参、预设返回；缺省 execFile，异常内部消化为 ok:false）。 */
export type GateProcessRunner = (
	command: string,
	args: readonly string[],
	cwd: string,
) => Promise<{ ok: boolean; text: string }>;

/** 门禁单命令超时（design D5：参照 COMMIT_TIMEOUT_MS 10 min 量级——含守卫钩子 vitest 段的慢度）。 */
export const GATE_TIMEOUT_MS = 10 * 60 * 1000;

const realGateRunner: GateProcessRunner = async (command, args, cwd) => {
	try {
		const { stdout } = await execFileAsync(command, [...args], {
			cwd,
			timeout: GATE_TIMEOUT_MS,
			windowsHide: true,
			maxBuffer: 8 * 1024 * 1024,
			// Windows 下 npm 是 .cmd shim，execFile 不带 shell 必 ENOENT（apply 批 D1 前置修复，探针实证：
			// spawn npm → ENOENT、shell: true → OK）——仅 npm 开 shell；args 是模块自构字面量（"run typecheck" /
			// "test"），无注入面；其余命令保持参数不被拼接（先例 cli-check.ts PATHEXT 注释）。
			...(command === "npm" ? { shell: true } : {}),
		});
		return { ok: true, text: stdout };
	} catch (error) {
		return { ok: false, text: describeError(error) };
	}
};

let gateRunner: GateProcessRunner = realGateRunner;

/** 测试注入门禁进程执行面；传 undefined 恢复生产实现。生产代码不得调用——接线在模块加载时已是真实面。 */
export function setGateRunner(next?: GateProcessRunner): void {
	gateRunner = next ?? realGateRunner;
}

/** 供门禁口径模块消费的执行入口（接缝状态的单一读取点；流程不直接持 set 面变量）。 */
export function runGateProcess(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<{ ok: boolean; text: string }> {
	return gateRunner(command, args, cwd);
}
