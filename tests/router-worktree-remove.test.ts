// removeDispatchWorktrees 测试（change durable-router-pr-gate 任务 2.2，design D11；helper 单源在
// support/worktree-testkit.ts，钩子注册留在本文件）。
// 随批测试清单：清理顺序先岛仓后外层仓、junction 先断链主检出依赖完好、幂等（已不存在即跳过）、
// 失败返回留痕文案不抛。
// 隔离纪律：临时 bare 仓 + 临时检出做真 git worktree remove / branch -D，注入面全走临时目录。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchWorktrees, removeDispatchWorktrees } from "../durable-ext/router-worktree";
import { defaultGit, WORKTREE_TIMEOUT_MS, type WorktreeGitRunner } from "../durable-ext/worktree-git";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { DISPATCH, ENTRY_HIT, git, islandWorktreePath, makeFixture, opts, outerWorktreePath } from "./support/worktree-testkit";
import { SDK_MARKER, makeSdkLinkFixture } from "./support/worktree-sdk-link-testkit";

const { cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

describe("removeDispatchWorktrees（任务 2.2，design D11）", () => {
	it("清理顺序先岛仓后外层仓：岛仓检出挂在外层仓检出目录内，外层先删会失效 gitdir（design D11）", async () => {
		const f = makeFixture();
		mkdirSync(join(f.islandCheckout, "node_modules"), { recursive: true });
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(created.ok).toBe(true);
		const calls: string[] = [];
		const spy: WorktreeGitRunner = async (args, cwd, timeoutMs) => {
			calls.push(`${cwd}::${args.join(" ")}`);
			return defaultGit(args, cwd, timeoutMs);
		};
		const removed = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot, runGit: spy });
		expect(removed.ok).toBe(true);
		const removeCalls = calls.filter((c) => c.includes("::worktree remove"));
		const islandRemove = removeCalls.findIndex((c) => c.startsWith(`${f.islandCheckout}::`));
		const outerRemove = removeCalls.findIndex((c) => c.startsWith(`${f.mainRepoRoot}::`));
		expect(islandRemove).toBeGreaterThan(-1);
		expect(outerRemove).toBeGreaterThan(-1);
		expect(islandRemove).toBeLessThan(outerRemove);
		// 检出与本地工作分支都清掉（branch --list 对不存在分支输出空且 exit 0）
		expect(existsSync(outerWorktreePath(f))).toBe(false);
		expect(git(["branch", "--list", `workbench/${DISPATCH}-agent`], f.mainRepoRoot).trim()).toBe("");
		expect(git(["branch", "--list", `workbench/${DISPATCH}-pi-backlog`], f.islandCheckout).trim()).toBe("");
	});

	it("remove 后检出与分支消失；二次 remove 幂等（已不存在即跳过，ok=true 不抛）", async () => {
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const first = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot });
		expect(first.ok).toBe(true);
		expect(existsSync(islandWorktreePath(f))).toBe(false);
		// 分支已删：二次 remove 对不存在的检出与分支全部跳过（幂等）
		const second = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot });
		expect(second.ok).toBe(true);
		expect(second.text).not.toContain("失败");
	});

	it("断链先于 remove：主检出依赖在拆后完好（审查 M7：防 worktree remove --force 贯穿联接误删）", async () => {
		const f = makeFixture();
		const depDir = join(f.islandCheckout, "node_modules");
		mkdirSync(depDir, { recursive: true });
		writeFileSyncKeep(depDir);
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(created.worktrees[1]?.nodeModulesLinked).toBe(true);
		const removed = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot });
		expect(removed.ok).toBe(true);
		// 联接已断、主检出依赖目录与内容完好（未穿透）
		expect(existsSync(join(created.worktrees[1]!.path, "node_modules"))).toBe(false);
		expect(existsSync(join(depDir, "marker.txt"))).toBe(true);
	});

	it("清理失败返回留痕文案不抛：worktree remove 注入拒绝 → ok=false、text 含失败全文（design D11 留痕不阻断）", async () => {
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const rejecting: WorktreeGitRunner = async (args, cwd, timeoutMs) => {
			if (args[0] === "worktree" && args[1] === "remove") throw new Error("injected remove failure");
			return defaultGit(args, cwd, timeoutMs);
		};
		const removed = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot, runGit: rejecting });
		expect(removed.ok).toBe(false);
		expect(removed.text).toContain("injected remove failure");
	});
});

// change worktree-cluster-sdk-link 任务 4.5：拆检出前断簇根 `_sdk-link`（spec Scenario：拆检出前断簇根
// `_sdk-link` —— 只摘联接、宿主 SDK 目录内容不动；幂等；断链失败 → ok=false + 其余仓照常推进）。
describe("removeDispatchWorktrees · 簇根 `_sdk-link`（change worktree-cluster-sdk-link §4）", () => {
	it("拆检出 → 簇根 `_sdk-link` 联接已摘（existsSync false）、宿主 SDK 目标目录内容完好（不穿透）", async () => {
		const f = makeSdkLinkFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(created.ok).toBe(true);
		const wtSdkLink = join(outerWorktreePath(f), "git", "github.com", "catlain", "_sdk-link");
		expect(existsSync(wtSdkLink)).toBe(true);
		const removed = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot });
		expect(removed.ok).toBe(true);
		expect(removed.text).not.toContain("失败");
		// 联接已摘、外层仓检出已删
		expect(existsSync(wtSdkLink)).toBe(false);
		expect(existsSync(outerWorktreePath(f))).toBe(false);
		// 宿主 SDK 目标目录内容完好（未穿透）
		expect(existsSync(join(f.sdkTarget, SDK_MARKER))).toBe(true);
	});

	it("二次 remove 幂等（簇根 `_sdk-link` 已不在即跳过，`ok=true`）", async () => {
		const f = makeSdkLinkFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(created.ok).toBe(true);
		const first = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot });
		expect(first.ok).toBe(true);
		// 二次 remove：簇根 `_sdk-link` 已不在（unlinkSdkLink lstat 不存在即 no-op）+ 检出 / 分支已删 → 全跳过
		const second = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot });
		expect(second.ok).toBe(true);
		expect(second.text).not.toContain("失败");
	});

	it("断链失败 → 外层仓该仓跳过 remove、留痕文案含「失败」、ok=false；岛仓照常推进（检出 / 分支照删）", async () => {
		const f = makeSdkLinkFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(created.ok).toBe(true);
		// 仅对簇根 `_sdk-link` 的断链抛错：注入的断链面对 `_sdk-link` 那条路径抛（node_modules 那条不抛、直接
		// no-op 模拟成功）——不用「先跑一遍正常 remove」的做法（那样检出已被删，断链场景无从复现）
		const seen: string[] = [];
		const unlinkSpy = (path: string) => {
			seen.push(path);
			if (path.endsWith("_sdk-link")) throw new Error("injected sdk unlink failure");
		};
		const removed = await removeDispatchWorktrees(DISPATCH, created.worktrees, { mainRepoRoot: f.mainRepoRoot, unlinkNodeModules: unlinkSpy });
		expect(removed.ok).toBe(false);
		expect(removed.text).toContain("失败");
		expect(removed.text).toContain("injected sdk unlink failure");
		// 外层仓该仓跳过 remove（簇根 `_sdk-link` 仍在、外层仓检出仍在、其分支仍在）
		expect(seen.some((p) => p.endsWith("_sdk-link"))).toBe(true);
		expect(existsSync(join(outerWorktreePath(f), "git", "github.com", "catlain", "_sdk-link"))).toBe(true);
		expect(existsSync(outerWorktreePath(f))).toBe(true);
		expect(git(["branch", "--list", `workbench/${DISPATCH}-agent`], f.mainRepoRoot).trim()).not.toBe("");
		// 其余仓（岛仓）照常推进：检出 / 分支照删
		expect(existsSync(islandWorktreePath(f))).toBe(false);
		expect(git(["branch", "--list", `workbench/${DISPATCH}-pi-backlog`], f.islandCheckout).trim()).toBe("");
		// 宿主 SDK 目标目录内容完好（未穿透）
		expect(existsSync(join(f.sdkTarget, SDK_MARKER))).toBe(true);
	});
});

function writeFileSyncKeep(dir: string): void {
	writeFileSync(join(dir, "marker.txt"), "keep me\n", "utf-8");
}
