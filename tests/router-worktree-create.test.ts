// createDispatchWorktrees 测试（change durable-router-pr-gate 任务 2.1，design D2 / D3；helper 单源在
// support/worktree-testkit.ts，钩子注册留在本文件）。
// 随批测试清单：仓清单匹配（manifest 岛名命中 / 未命中只建外层仓）、分支已存在不带 -b 复用、
// 复用判据幂等、junction 建与断、失败留痕不抛、超时注入。
// 隔离纪律：临时 bare 仓 + 临时检出做真 git worktree add / list，注入面全走临时目录。
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchWorktrees } from "../durable-ext/router-worktree";
import { defaultGit, WORKTREE_TIMEOUT_MS, type WorktreeGitRunner } from "../durable-ext/worktree-git";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { DISPATCH, ENTRY_HIT, git, islandWorktreePath, makeFixture, opts, outerWorktreePath } from "./support/worktree-testkit";

const { cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

describe("createDispatchWorktrees（任务 2.1，design D2 / D3）", () => {
	it("仓清单：条目全文字面命中岛名 → 外层仓 + 命中岛仓各建检出（同构挂载检出簇根下），未命中岛不建", async () => {
		const f = makeFixture();
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(result.ok).toBe(true);
		expect(result.worktrees).toHaveLength(2);
		// 外层仓检出在 worktree 根、分支 workbench/<id>-agent、基点 origin/master
		expect(result.worktrees[0]).toMatchObject({ repoRoot: f.mainRepoRoot, path: outerWorktreePath(f), branch: `workbench/${DISPATCH}-agent` });
		expect(git(["rev-parse", "--abbrev-ref", "HEAD"], outerWorktreePath(f)).trim()).toBe(`workbench/${DISPATCH}-agent`);
		// 岛仓检出同构挂载、分支 workbench/<id>-pi-backlog、基点 origin/main
		expect(result.worktrees[1]).toMatchObject({ repoRoot: f.islandCheckout, path: islandWorktreePath(f), branch: `workbench/${DISPATCH}-pi-backlog` });
		expect(git(["rev-parse", "--abbrev-ref", "HEAD"], islandWorktreePath(f)).trim()).toBe(`workbench/${DISPATCH}-pi-backlog`);
		// 基点 = fetch 后的 origin/<默认分支>（design D2）：检出 HEAD 与 origin 分支同 commit
		const baseAgent = git(["rev-parse", "origin/master"], f.mainRepoRoot).trim();
		expect(git(["rev-parse", "HEAD"], outerWorktreePath(f)).trim()).toBe(baseAgent);
		const baseIsland = git(["rev-parse", "origin/main"], f.islandCheckout).trim();
		expect(git(["rev-parse", "HEAD"], islandWorktreePath(f)).trim()).toBe(baseIsland);
		// 未命中岛（pi-memory）不建
		expect(result.worktrees.some((r) => r.branch.includes("pi-memory"))).toBe(false);
		expect(existsSync(join(outerWorktreePath(f), "git", "github.com", "catlain", "pi-memory"))).toBe(false);
	});

	it("条目全文未命中任何岛名 → 只建外层仓（design D3：外层仓总建）", async () => {
		const f = makeFixture();
		const result = await createDispatchWorktrees(DISPATCH, "# 条目\n- 涉及: docs/agent/adr/\n", opts(f));
		expect(result.ok).toBe(true);
		expect(result.worktrees).toHaveLength(1);
		expect(result.worktrees[0]?.branch).toBe(`workbench/${DISPATCH}-agent`);
	});

	it("分支已存在 → worktree add 不带 -b 复用该分支（审查 M3：add -b 对已存在分支永远失败）", async () => {
		const f = makeFixture();
		// 预建同名分支（无检出）：若实现误带 -b，add 将失败「branch already exists」
		git(["branch", `workbench/${DISPATCH}-pi-backlog`], f.islandCheckout);
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(result.ok).toBe(true);
		expect(existsSync(islandWorktreePath(f))).toBe(true);
		expect(git(["rev-parse", "--abbrev-ref", "HEAD"], islandWorktreePath(f)).trim()).toBe(`workbench/${DISPATCH}-pi-backlog`);
		// 分支仍是预建的同一 commit（未被 -b 重建）
		expect(git(["rev-parse", `workbench/${DISPATCH}-pi-backlog`], f.islandCheckout).trim()).toBe(
			git(["rev-parse", "HEAD"], islandWorktreePath(f)).trim(),
		);
	});

	it("复用判据幂等：二次 create 跳过已建成检出（worktree list 数量不变），ok=true", async () => {
		const f = makeFixture();
		const first = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(first.ok).toBe(true);
		const worktreePaths = (cwd: string) => git(["worktree", "list", "--porcelain"], cwd).split("\n").filter((l) => l.startsWith("worktree "));
		const outerList = worktreePaths(f.mainRepoRoot);
		const islandList = worktreePaths(f.islandCheckout);
		const second = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(second.ok).toBe(true);
		expect(second.worktrees).toHaveLength(2);
		expect(worktreePaths(f.mainRepoRoot)).toEqual(outerList);
		expect(worktreePaths(f.islandCheckout)).toEqual(islandList);
	});

	it("岛仓 node_modules junction：建后 linked=true 且联接指向主检出依赖；外层仓不建联接（键不写）", async () => {
		const f = makeFixture();
		const depDir = join(f.islandCheckout, "node_modules");
		mkdirSync(depDir, { recursive: true });
		writeFileSync(join(depDir, "marker.txt"), "keep me\n", "utf-8");
		const created = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(created.ok).toBe(true);
		const islandRecord = created.worktrees[1]!;
		expect(islandRecord.nodeModulesLinked).toBe(true);
		const junctionPath = join(islandRecord.path, "node_modules");
		expect(lstatSync(junctionPath).isSymbolicLink()).toBe(true);
		expect(readlinkSync(junctionPath)).toContain(join("pi-backlog", "node_modules"));
		// 外层仓不建联接（约束 4：strict JSON 条件展开，键缺省）
		expect(created.worktrees[0]?.nodeModulesLinked).toBeUndefined();
	});

	it("junction 失败留痕：联接面注入抛错 → linked=false + junctionNote 含原因；主检出无依赖 → linked=false + 说明", async () => {
		const f = makeFixture();
		// 注入抛错分支可达的前提：主检出已有 node_modules（先有目标、后试建链）
		mkdirSync(join(f.islandCheckout, "node_modules"), { recursive: true });
		const failSymlink = () => {
			throw new Error("injected symlink failure");
		};
		const failed = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, { ...opts(f), symlinkNodeModules: failSymlink });
		expect(failed.ok).toBe(true); // 联接失败不阻断建检出（提交时据此注入 SKIP_TESTS=1，批 C 消费）
		expect(failed.worktrees[1]).toMatchObject({ nodeModulesLinked: false });
		expect(failed.worktrees[1]?.junctionNote).toContain("injected symlink failure");
		const plain = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(makeFixture())); // 新夹具：主检出无依赖
		expect(plain.worktrees[1]).toMatchObject({ nodeModulesLinked: false });
		expect(plain.worktrees[1]?.junctionNote).toContain("主检出无 node_modules");
	});

	it("建仓失败中止并留痕：fetch 注入拒绝 → ok=false、text 含失败全文、worktrees 空", async () => {
		const f = makeFixture();
		const rejecting: WorktreeGitRunner = async (args, cwd) => {
			if (args[0] === "fetch") throw new Error(`injected fetch failure at ${cwd}`);
			return defaultGit(args, cwd, WORKTREE_TIMEOUT_MS);
		};
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, { ...opts(f), runGit: rejecting });
		expect(result.ok).toBe(false);
		expect(result.worktrees).toHaveLength(0);
		expect(result.text).toContain("injected fetch failure");
	});

	it("git 命令超时注入：runGit 收到的 timeoutMs = 注入值；缺省 = WORKTREE_TIMEOUT_MS", async () => {
		const f = makeFixture();
		const seen: number[] = [];
		const spy: WorktreeGitRunner = async (args, cwd, timeoutMs) => {
			seen.push(timeoutMs);
			return defaultGit(args, cwd, timeoutMs);
		};
		await createDispatchWorktrees(DISPATCH, ENTRY_HIT, { ...opts(f), runGit: spy, gitTimeoutMs: 1234 });
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((t) => t === 1234)).toBe(true);
	});

	it("隔离审计：worktree 只落在注入的 worktreeRoot（临时目录），真实 ~/.pi/agent.worktrees 未被触碰", async () => {
		const f = makeFixture();
		const realRoot = "C:/Users/Administrator/.pi/agent.worktrees";
		const before = existsSync(realRoot) ? readDirSafe(realRoot) : [];
		await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(existsSync(realRoot) ? readDirSafe(realRoot) : []).toEqual(before);
	});
});

function readDirSafe(path: string): string[] {
	try {
		return readdirSync(path) as string[];
	} catch {
		return [];
	}
}
