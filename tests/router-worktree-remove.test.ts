// removeDispatchWorktrees 测试（change durable-router-pr-gate 任务 2.2，design D11；helper 单源在
// support/worktree-testkit.ts，钩子注册留在本文件）。
// 随批测试清单：清理顺序先岛仓后外层仓、junction 先断链主检出依赖完好、幂等（已不存在即跳过）、
// 失败返回留痕文案不抛。
// 隔离纪律：临时 bare 仓 + 临时检出做真 git worktree remove / branch -D，注入面全走临时目录。
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchWorktrees, removeDispatchWorktrees } from "../durable-ext/router-worktree";
import { defaultGit, WORKTREE_TIMEOUT_MS, type WorktreeGitRunner } from "../durable-ext/worktree-git";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { DISPATCH, ENTRY_HIT, git, islandWorktreePath, makeFixture, opts, outerWorktreePath } from "./support/worktree-testkit";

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

	it("清理失败返回留痕文案不抛：worktree remove 注入拒绝 + fallback 也失败 → ok=false、text 含失败全文（4.9.4 ①，design D11 留痕不阻断）", async () => {
		// 4.9.4 ①（R2 Major 1 订正）：remove 抛错后目录仍在 → 走 fallback（design D4）；要断言 ok=false 须
		// 注入 fallback 也失败（removeDir 抛错）。remove 抛错原文（removeError）+ fallback 失败行都入 lines。
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const rejecting: WorktreeGitRunner = async (args, cwd, timeoutMs) => {
			if (args[0] === "worktree" && args[1] === "remove") throw new Error("injected remove failure");
			return defaultGit(args, cwd, timeoutMs);
		};
		const removed = await removeDispatchWorktrees(DISPATCH, created.worktrees, {
			mainRepoRoot: f.mainRepoRoot,
			runGit: rejecting,
			removeDir: () => {
				throw new Error("injected fallback remove failure");
			},
		});
		expect(removed.ok).toBe(false);
		expect(removed.text).toContain("injected remove failure");
		expect(removed.text).toContain("injected fallback remove failure");
		// 目录还在（fallback 失败未删）
		expect(existsSync(outerWorktreePath(f))).toBe(true);
	});

	// ---- 4.7 / 4.9.4 ②（change fix-router-reconcile-doc-close-gaps §4 后半，design D4 fallback）----

	it("4.7 ① ：remove 后目录仍残留（exit 0 未清树）→ fallback 递归删 + 检出 `_sdk-link` junction 先断链（目标完好）", async () => {
		// 恒 0 退出码的假 git：worktree remove 报成功但不删目录 → existsSync(record.path) 仍真 → 入口 2；
		// branch -D 也假成功 → 不存在 ③ 失败干扰，ok 可为 true。
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const outer = created.worktrees[0]!;
		// `_sdk-link` junction 指向带 marker 的目标目录（「主检出依赖」的替身；makeFixture 的 mainClusterRoot
		// 下无 _sdk-link，linkSdkLink 会留痕「主检出无 _sdk-link」——故手工建源）
		const sdkTarget = join(f.root, "sdk-link-target");
		mkdirSync(sdkTarget, { recursive: true });
		writeFileSync(join(sdkTarget, "marker.txt"), "sdk marker\n", "utf-8");
		const sdkLinkInWt = join(outer.path, "git", "github.com", "catlain", "_sdk-link");
		symlinkSync(realpathSync(sdkTarget), sdkLinkInWt, "junction");
		// 固化状态：目录残留（假 git 不删、所有调用全 0 返回）
		const okGit: WorktreeGitRunner = async () => ({ stdout: "", stderr: "" });
		const removed = await removeDispatchWorktrees(DISPATCH, [outer], { mainRepoRoot: f.mainRepoRoot, runGit: okGit });
		// 结果面：检出目录被 fallback 递归删掉、成功行入 text、ok 为 true（无「失败」字样）
		expect(removed.ok).toBe(true);
		expect(removed.text).toContain("检出不在了，清理成功");
		expect(existsSync(outer.path)).toBe(false);
		// `_sdk-link` 先断链，目标目录与 marker 完好（未穿透误删主检出依赖）
		expect(existsSync(sdkLinkInWt)).toBe(false);
		expect(existsSync(join(sdkTarget, "marker.txt"))).toBe(true);
	});

	it("4.7 ② ：fallback 失败 → 只留痕不抛、ok=false（注入抛错的 removeDir）", async () => {
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const outer = created.worktrees[0]!;
		const okGit: WorktreeGitRunner = async () => ({ stdout: "", stderr: "" });
		const removed = await removeDispatchWorktrees(DISPATCH, [outer], {
			mainRepoRoot: f.mainRepoRoot,
			runGit: okGit,
			removeDir: () => {
				throw new Error("injected fallback failure");
			},
		});
		// 不抛；text 含 fallback 失败全文、ok=false；目录未被删
		expect(removed.ok).toBe(false);
		expect(removed.text).toContain("清理失败");
		expect(removed.text).toContain("injected fallback failure");
		expect(existsSync(outer.path)).toBe(true);
	});

	it("4.9.4 ② ：worktree remove 抛错但 fallback 删成功（注入 removeDir 假面）→ 目录消失、ok === true（design D4：清理视同成功）", async () => {
		// 与 4.7 分工：本条是「remove 抛错」入口（4.7 ① 是「exit 0 + 残留」入口）。
		// design D4 口径（批 R1 选 B 改码后已实现）：fallback 删成功 → 只 push 成功行、remove 抛错原文不留 →
		// lines 无「失败」字样 → ok 翻 true；且 fallback 成功后先 `git worktree prune` 清 `.git/worktrees/`
		// 元数据，③ branch -D 才不报 used by worktree（否则落最外层 catch 又变 ok=false）。
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const outer = created.worktrees[0]!;
		const rejecting: WorktreeGitRunner = async (args, cwd, timeoutMs) => {
			if (args[0] === "worktree" && args[1] === "remove") throw new Error("injected remove failure");
			return defaultGit(args, cwd, timeoutMs);
		};
		const fakeRemoveDirs: string[] = [];
		const removed = await removeDispatchWorktrees(DISPATCH, [outer], {
			mainRepoRoot: f.mainRepoRoot,
			runGit: rejecting,
			// 假面真删（fallback 移除目录面；真 rmSync 只作用于临时检出目录）
			removeDir: (normalizedPath) => {
				fakeRemoveDirs.push(normalizedPath);
				rmSync(normalizedPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			},
		});
		// 结果面：fallback 删成功行在、目录消失（删除面被调）；ok === true（清理视同成功）
		expect(fakeRemoveDirs).toContain(outer.path);
		expect(removed.text).toContain("检出不在了，清理成功");
		expect(existsSync(outer.path)).toBe(false);
		// remove 抛错原文不留（fallback 已删干净）、本地工作分支也被 ③ 删掉（prune 后 branch -D 不报 used by worktree）
		expect(removed.text).not.toContain("injected remove failure");
		expect(removed.text).not.toContain("清理失败");
		expect(removed.ok).toBe(true);
		expect(git(["branch", "--list", `workbench/${DISPATCH}-agent`], f.mainRepoRoot).trim()).toBe("");
	});

	it("verify R2 N1：prune 抛错不跳 ③ branch -D、不与「清理成功」行并存（自有 try/catch 隔离）→ ok=false + 分支仍被删", async () => {
		// ②.6 prune 抛错路径：旧实码无 try/catch → 落整仓级 catch → 跳 ③ + lines 同时含成功与失败两条矛盾文案。
		// 修后：prune 抛错只 push 一行 prune 失败留痕（含「失败」→ ok=false），③ branch -D 仍跑（分支被删）。
		const f = makeFixture();
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		const outer = created.worktrees[0]!;
		const gitCalls: string[] = [];
		let pruneCalls = 0;
		const pruneThrowing: WorktreeGitRunner = async (args, cwd, timeoutMs) => {
			gitCalls.push(args.join(" "));
			if (args[0] === "worktree" && args[1] === "prune") {
				pruneCalls += 1;
				throw new Error("injected prune failure");
			}
			if (args[0] === "worktree" && args[1] === "remove") throw new Error("injected remove failure");
			return defaultGit(args, cwd, timeoutMs);
		};
		const removed = await removeDispatchWorktrees(DISPATCH, [outer], {
			mainRepoRoot: f.mainRepoRoot,
			runGit: pruneThrowing,
			removeDir: (normalizedPath) => {
				rmSync(normalizedPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			},
		});
		// prune 被调 1 次且抛错；prune 抛错不跳 ③——branch -D 仍被调（实参在 gitCalls 里）→ 分支被删
		// 注：此时 `.git/worktrees` 元数据仍在（prune 抛错）→ branch -D 也会报 used by worktree → 落最外层 catch；
		// 本用例只断言「不跳 ③」与「不产生互相矛盾的文案」——branch -D 确实被调用即证明未跳。
		expect(pruneCalls).toBe(1);
		expect(gitCalls).toContain(`branch -D workbench/${DISPATCH}-agent`);
		// 留痕：有 prune 失败行（含 injected prune failure）、ok=false
		expect(removed.text).toContain("injected prune failure");
		expect(removed.ok).toBe(false);
		// verify R3 OMISSION-1 锁死：prune 抛错时不得与「清理成功」行并存（成功行延迟到 prune 成功后才 push）
		expect(removed.text).not.toContain("检出不在了，清理成功");
	});
});

function writeFileSyncKeep(dir: string): void {
	writeFileSync(join(dir, "marker.txt"), "keep me\n", "utf-8");
}
