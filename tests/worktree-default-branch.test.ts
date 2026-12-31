// originDefaultBranch 默认分支解析测试（change durable-router-pr-gate 批 B 约束 6 / 任务 2.1 基线⑤）：
// origin/HEAD 缺失（git init + remote add 建的仓没有该 ref）→ 回退 manifest protectedBranch
// （外层仓 agentHome 键 / 岛仓按仓目录名查 / 未命中取 default 键），两者皆无才报错留痕；
// origin/HEAD 在时仍以 symbolic-ref 结果优先（回归主路径）。
// 隔离纪律：临时 clone / init-only 检出（support/worktree-testkit.ts），不碰真实仓。
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchWorktrees } from "../durable-ext/router-worktree";
import { defaultGit, originDefaultBranch } from "../durable-ext/worktree-git";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { DISPATCH, ENTRY_HIT, git, islandWorktreePath, makeFixture, makeInitOnlyCheckout, opts, outerWorktreePath } from "./support/worktree-testkit";

const { cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

const TIMEOUT = 60_000;
const BRANCH_TIMEOUT = 5_000;

/** 删除 clone 仓的 origin/HEAD（模拟 git init + remote add 形态：fetch 默认不建该 ref）。 */
function stripOriginHead(checkout: string): void {
	git(["symbolic-ref", "-d", "refs/remotes/origin/HEAD"], checkout);
	expect(() => git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], checkout)).toThrow();
}

/** 覆写夹具 manifest（protectedBranch 回退表逐用例定制）。 */
function writeManifest(f: ReturnType<typeof makeFixture>, protectedBranch: unknown): void {
	writeFileSync(
		f.manifestPath,
		JSON.stringify({ islands: ["pi-backlog", "pi-memory"], ...(protectedBranch !== undefined ? { protectedBranch } : {}) }),
		"utf-8",
	);
}

describe("originDefaultBranch（批 B 约束 6：origin/HEAD 缺失回退 manifest protectedBranch）", () => {
	it("origin/HEAD 在 → symbolic-ref 结果优先（clone 仓主路径回归：外层 master / 岛 main）", async () => {
		const f = makeFixture();
		expect(await originDefaultBranch(defaultGit, f.mainRepoRoot, BRANCH_TIMEOUT, { mainRepoRoot: f.mainRepoRoot, manifestPath: f.manifestPath })).toBe("master");
		expect(await originDefaultBranch(defaultGit, f.islandCheckout, BRANCH_TIMEOUT, { mainRepoRoot: f.mainRepoRoot, manifestPath: f.manifestPath })).toBe("main");
	});

	it("origin/HEAD 缺失 + manifest agentHome 键 → 外层仓取 agentHome（优先于 default）", async () => {
		const f = makeFixture();
		stripOriginHead(f.mainRepoRoot);
		writeManifest(f, { agentHome: "master", default: "develop" });
		expect(await originDefaultBranch(defaultGit, f.mainRepoRoot, BRANCH_TIMEOUT, { mainRepoRoot: f.mainRepoRoot, manifestPath: f.manifestPath })).toBe("master");
	});

	it("origin/HEAD 缺失 + manifest 岛名键 → 岛仓按仓目录名查（pi-backlog）", async () => {
		const f = makeFixture();
		stripOriginHead(f.islandCheckout);
		writeManifest(f, { agentHome: "master", "pi-backlog": "main", default: "develop" });
		expect(await originDefaultBranch(defaultGit, f.islandCheckout, BRANCH_TIMEOUT, { mainRepoRoot: f.mainRepoRoot, manifestPath: f.manifestPath })).toBe("main");
	});

	it("origin/HEAD 缺失 + manifest 无岛名键 → 未命中取 default 键", async () => {
		const f = makeFixture();
		stripOriginHead(f.islandCheckout);
		writeManifest(f, { agentHome: "master", default: "develop" });
		expect(await originDefaultBranch(defaultGit, f.islandCheckout, BRANCH_TIMEOUT, { mainRepoRoot: f.mainRepoRoot, manifestPath: f.manifestPath })).toBe("develop");
	});

	it("两者皆无（origin/HEAD 缺失 + manifest 无 protectedBranch）→ 报错留痕（含回退面说明）", async () => {
		const f = makeFixture();
		stripOriginHead(f.mainRepoRoot);
		writeManifest(f, undefined);
		await expect(originDefaultBranch(defaultGit, f.mainRepoRoot, BRANCH_TIMEOUT, { mainRepoRoot: f.mainRepoRoot, manifestPath: f.manifestPath })).rejects.toThrow(/protectedBranch/);
	});

	it("集成：init-only 检出（真实无 origin/HEAD 形态）走 createDispatchWorktrees 全流程 → 回退建仓成功、基点 = origin/<回退分支>", async () => {
		const f = makeFixture();
		// 岛仓换成 git init + remote add + fetch 形态（同名路径，opts(f) 口径不变）；同路径覆写前先删 clone 检出
		rmSync(f.islandCheckout, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		const islandCheckout = makeInitOnlyCheckout(f.root, "pi-backlog", join(f.root, "origin-pi-backlog.git"), "main");
		writeManifest(f, { agentHome: "master", "pi-backlog": "main" });
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, { ...opts(f), mainClusterRoot: f.root });
		expect(result.ok).toBe(true);
		expect(result.worktrees).toHaveLength(2);
		expect(git(["rev-parse", "--abbrev-ref", "HEAD"], outerWorktreePath(f)).trim()).toBe(`workbench/${DISPATCH}-agent`);
		expect(git(["rev-parse", "--abbrev-ref", "HEAD"], islandWorktreePath(f)).trim()).toBe(`workbench/${DISPATCH}-pi-backlog`);
		// 基点 = fetch 后的 origin/main（回退分支与 clone 形态一致；init-only 本体 unborn，rev-parse 取新检出）
		expect(git(["rev-parse", "HEAD"], islandWorktreePath(f)).trim()).toBe(git(["rev-parse", "origin/main"], islandCheckout).trim());
	});
});
