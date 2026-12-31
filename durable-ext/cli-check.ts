// CLI 可用性自检（change durable-router-owner-worker 任务 6.8，design D14 ④）：
// 起实例时检查 openspec / node / python 在 PATH，缺项 console 报告（不中止启动）。
// Windows 下 openspec / python 常是 .cmd shim 或 python.exe，裸 which/where 不一定命中 PATHEXT 解析——
// 用 spawnSync(`<cmd> --version>`, { shell: true }) 实测：shell:true 时 Windows 经 cmd.exe 按 PATHEXT
// 解析 .cmd/.exe，Unix 经 /bin/sh 按 PATH 解析，两端行为一致；命令可执行（exit 0）即在 PATH 可用。
import { spawnSync } from "node:child_process";

/** 自检目标命令（design D14 ④：opsx 门禁依赖的三件）。 */
const REQUIRED_CLIS = ["openspec", "node", "python"] as const;

/** 单命令探测：能在 PATH 解析并成功执行 → true。任何 spawn 错误 / 非零退出 / 无输出都算缺项。 */
function probeCli(command: string): boolean {
	try {
		// timeout 兜底：--version 卡死（如 Windows Store 的 python.exe 别名弹窗）按缺项处理
		const result = spawnSync(`${command} --version`, { shell: true, timeout: 10_000, encoding: "utf-8" });
		return result.status === 0;
	} catch {
		return false;
	}
}

/**
 * CLI 可用性自检（任务 6.8；spec「CLI 缺项告警」场景）：逐项探测 REQUIRED_CLIS，缺项逐条 console
 * 报告。返回缺项清单（宿主可再加工）；只报告不中止启动（spec 场景 THEN 只断言报告，不断言退出）。
 */
export async function reportCliAvailability(): Promise<string[]> {
	const missing: string[] = [];
	for (const command of REQUIRED_CLIS) {
		if (!probeCli(command)) missing.push(command);
	}
	if (missing.length > 0) {
		console.warn(`[workbench] CLI 自检：以下命令不在 PATH 或不可执行——${missing.join(", ")}。相关 opsx 环节可能无法运行。`);
	} else {
		console.log(`[workbench] CLI 自检：${REQUIRED_CLIS.join(" / ")} 均可用。`);
	}
	return missing;
}
