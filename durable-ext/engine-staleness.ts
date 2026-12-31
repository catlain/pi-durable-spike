// 引擎副本过期自检（change durable-router-owner-worker 批 T 任务 6.17，design D16 ②）：
// 起 workbench 实例时（与 reportCliAvailability 同一处调用，workbench.ts）比对 backlog-engine.js
// 头部 banner 的来源 hash 与 pi-backlog 现行 HEAD——不一致则 console.warn 一行提醒重打包。
// 设计取舍（design D16 ②）：不做成测试断言（pi-backlog 每次无关提交都会打断 spike 测试）；
// 自检只落在「起实例前」这个唯一要紧的时点。git 不可用 / 非 git 目录 / banner 缺失 → 静默跳过
// （spike 可能被复制到无 git 环境，自检失败不应阻碍启动）。纯函数部分（banner 解析 + 比对）
// 单独导出供测试（tests/engine-staleness.test.ts）。
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLUSTER_ROOT } from "./paths.ts";

/** backlog-engine.js 物理位置（与本模块同目录）。 */
const ENGINE_FILE = join(dirname(fileURLToPath(import.meta.url)), "backlog-engine.js");
/** 上游 pi-backlog 仓目录（簇根下）。 */
const UPSTREAM_DIR = join(CLUSTER_ROOT, "pi-backlog");

/**
 * 从引擎产物文本解析 banner 的来源短 hash（纯函数）。
 * banner 形如 `// generated from pi-backlog@78550ca 2026-12-31T… by scripts/bundle-engines.mjs — do not edit`；
 * 匹配不到（老产物无戳 / 文件缺失）返回 undefined → 调用方静默跳过。
 */
export function parseBannerHash(engineText: string): string | undefined {
	const match = /^\/\/ generated from pi-backlog@([0-9a-f]+) /m.exec(engineText);
	return match?.[1];
}

/**
 * 比对结论（纯函数）：banner hash 与上游 HEAD 一致或任一方未知 → undefined（不输出）；
 * 不一致 → 一行警告文案（含两侧 hash 与重打包指引）。
 */
export function stalenessWarning(bannerHash: string | undefined, headHash: string | undefined): string | undefined {
	if (bannerHash === undefined || headHash === undefined) return undefined;
	if (bannerHash === headHash) return undefined;
	return (
		`[workbench] backlog-engine.js 副本过期：副本来源 pi-backlog@${bannerHash}、现 HEAD pi-backlog@${headHash}，` +
		`请运行 npm run bundle:engines 同步（design D16）。`
	);
}

/** 上游 pi-backlog 的 HEAD 短 hash；git 不可用 / 非 git 目录 / 命令失败 → undefined（静默跳过）。 */
function upstreamHead(): string | undefined {
	try {
		const result = spawnSync(`git -C "${UPSTREAM_DIR}" rev-parse --short HEAD`, {
			shell: true,
			timeout: 10_000,
			encoding: "utf-8",
		});
		const hash = result.status === 0 ? result.stdout.trim() : "";
		return hash !== "" ? hash : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 引擎副本过期自检（design D16 ②；spec「副本带来源戳并在起实例时自检过期」）：banner 与上游
 * HEAD 不一致时 console.warn 一行；一致或任一侧未知（非 git 环境 / banner 缺失 / 文件缺失）不输出。
 * 只报告不中止启动（与 reportCliAvailability 同口径）。
 */
export function reportEngineStaleness(): void {
	if (!existsSync(ENGINE_FILE)) return;
	let bannerHash: string | undefined;
	try {
		bannerHash = parseBannerHash(readFileSync(ENGINE_FILE, "utf-8"));
	} catch {
		return;
	}
	const warning = stalenessWarning(bannerHash, upstreamHead());
	if (warning !== undefined) console.warn(warning);
}
