// 引擎打包脚本（change durable-router-owner-worker 批 T 任务 6.17，design D16 ①）：
// 把「照搬引擎」的一次性 esbuild 命令脚本化，并在产物头部写来源戳（上游标识 + 生成时刻），
// 使副本可自证快照时刻（过期自检见 durable-ext/engine-staleness.ts，design D16 ②）。
// 用法：npm run bundle:engines（等价 node scripts/bundle-engines.mjs，须在 pi-durable-spike 目录下）。
// esbuild 取 web/node_modules 里那份（vitest 传递依赖，spike 自身 devDependencies 无 esbuild）：
// 经 createRequire(<spike>/web/package.json) 解析，与 vitest 运行时同一物理副本。
// 引擎产物只能由本脚本生成，禁止手改（banner 的 do not edit）。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const spikeDir = resolve(scriptDir, "..");
const clusterRoot = resolve(spikeDir, "..");
const require = createRequire(join(spikeDir, "web", "package.json"));
const esbuild = require("esbuild");

/** 上游仓库的短 hash（git -C <repo> rev-parse --short HEAD）；失败即失败退出（来源戳缺了等于没打）。 */
function shortHead(repoDir) {
	return execFileSync("git", ["-C", repoDir, "rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
}

/** @pi-atelier/shared-utils 的版本号（读 ../pi-shared-utils/package.json）。 */
function sharedUtilsVersion() {
	const pkg = JSON.parse(readFileSync(join(clusterRoot, "pi-shared-utils", "package.json"), "utf-8"));
	return pkg.version;
}

const stamp = new Date().toISOString();

// 两个打包入口与原一次性命令同参（--bundle --format=esm --platform=node），来源戳按上游分写：
// backlog 引擎 ← pi-backlog@<短 hash>（hash 供 engine-staleness.ts 对 HEAD 判漂移）；
// agents 引擎 ← @pi-atelier/shared-utils@<版本>（shared-utils 无每提交对齐需求，版本号足够定位）。
const targets = [
	{
		entry: "durable-ext/backlog-entry.ts",
		outfile: "durable-ext/backlog-engine.js",
		source: `pi-backlog@${shortHead(join(clusterRoot, "pi-backlog"))}`,
	},
	{
		entry: "durable-ext/agents-entry.ts",
		outfile: "durable-ext/agents-engine.js",
		source: `@pi-atelier/shared-utils@${sharedUtilsVersion()}`,
	},
];

for (const target of targets) {
	const banner = `// generated from ${target.source} ${stamp} by scripts/bundle-engines.mjs — do not edit`;
	await esbuild.build({
		entryPoints: [join(spikeDir, target.entry)],
		bundle: true,
		format: "esm",
		platform: "node",
		outfile: join(spikeDir, target.outfile),
		banner: { js: banner },
		logLevel: "warning",
	});
	console.log(`bundled ${target.outfile} ← ${target.source}`);
}
