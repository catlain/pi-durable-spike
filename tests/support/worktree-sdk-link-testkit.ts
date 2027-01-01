// 簇根 `_sdk-link` 测试夹具（change worktree-cluster-sdk-link 任务 4.1；helper 单源独立成文件，不塞
// `worktree-testkit.ts`——后者 194 行已贴近 shepherd 200 行阈值，§4 专属夹具单独落一个文件不动既有夹具）。
// 隔离纪律（任务书硬约束）：伪 SDK 目标是 tempDirRegistry 登记的临时目录（带 marker 文件）、主检出簇根
// `_sdk-link` 建在 `makeFixture()` 的临时根下——**绝不触碰真实 ~/.pi/agent 的 `_sdk-link` 或宿主全局 SDK**。
// 既有 `makeFixture()` / `opts(f)` 的注入面与行为零改动（老用例走「主检出簇根无 `_sdk-link`」分支）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSymlinkNodeModules } from "../../durable-ext/worktree-junction";
import { tempDirRegistry } from "./temp-dir-testkit";
import { makeFixture, type Fixture } from "./worktree-testkit";

/** 伪 SDK 目录里的 marker 文件名（建链 / 断链前后比对「内容完好、未穿透」用）。 */
export const SDK_MARKER = "sdk-marker.txt";

export type SdkLinkFixture = Fixture & {
	/** 宿主 SDK 目标的替身目录（临时目录，含 marker 文件）。 */
	readonly sdkTarget: string;
	/** 主检出簇根（`mainClusterRoot` = `root`）下的 `_sdk-link` 链接位。 */
	readonly mainSdkLink: string;
};

/**
 * 主检出簇根带 `_sdk-link` 的夹具（任务 4.1）：在标准夹具之上，给 `mainClusterRoot`（= `root`）建一条
 * 指向临时伪 SDK 目录的 junction——即「主检出簇根 `_sdk-link` 存在」这一前提。`mainClusterRoot` / `opts(f)`
 * 的形状不变（`opts(f)` 仍原样可用）；伪 SDK 目录与 marker 文件随 tempDir 清理。
 */
export function makeSdkLinkFixture(): SdkLinkFixture {
	const f = makeFixture();
	// 伪 SDK 目录与 fixture 根同父（都经 tempDirRegistry 登记 → afterEach 统一清理）
	const sdkTarget = join(tempDirRegistry().tempDir("sdk-target-"), "sdk");
	writeFileSyncMarker(sdkTarget);
	const mainSdkLink = join(f.mainClusterRoot, "_sdk-link");
	defaultSymlinkNodeModules(sdkTarget, mainSdkLink);
	return { ...f, sdkTarget, mainSdkLink };
}

/** 在伪 SDK 目录里落 marker 文件（先建目录）。 */
export function writeFileSyncMarker(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, SDK_MARKER), "keep me\n", "utf-8");
}
