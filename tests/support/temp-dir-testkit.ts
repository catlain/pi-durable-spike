// 临时目录夹具（change durable-router-owner-worker 测试支撑；2026-12-31 拆分 router-stage-gate.test.ts 时建为单源——
// 此前 7 个测试文件各有一份本地副本，合并前已逐份比对：tempDir 函数体与 afterEach 清理体逐字相同、零语义差异）。
// 钩子注册位置保持各测试文件原样：文件顶层 `const { tempDir, cleanupTempDirs } = tempDirRegistry();` +
// `afterEach(cleanupTempDirs);`，本文件只提供创建与清理的实现体（不注册钩子）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 临时目录登记（每个测试文件顶层调用一次 tempDirRegistry 取得）。 */
export type TempDirRegistry = {
	/** 建一个临时目录并登记，返回绝对路径。 */
	tempDir: (prefix: string) => string;
	/** 删除全部已登记的临时目录（登记表随之清空）；交给各文件的 afterEach。 */
	cleanupTempDirs: () => void;
};

export function tempDirRegistry(): TempDirRegistry {
	const tempDirs: string[] = [];
	return {
		tempDir: (prefix) => {
			const dir = mkdtempSync(join(tmpdir(), prefix));
			tempDirs.push(dir);
			return dir;
		},
		cleanupTempDirs: () => {
			// Windows 上杀软可能延迟删除刚写过的文件：带重试
			for (const dir of tempDirs.splice(0)) {
				rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			}
		},
	};
}
