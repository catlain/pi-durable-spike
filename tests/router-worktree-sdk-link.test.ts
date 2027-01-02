// createDispatchWorktrees 的 _sdk-link junction 用例（change durable-pr-review-gate 任务 2.2，design D10；
// 从 router-worktree-create.test.ts 拆出——shepherd 200 行阈值；helper 单源在 support/worktree-testkit.ts）。
// 口径：外层仓检出后、检出簇根（检出内 git/github.com/catlain，与主检出同构相对位置）缺 _sdk-link 时
// 经簇根 scripts/sdk-link.mjs（ensureSdkLink：链接性 + 版本双校验 + 安全换入）建 junction——门禁 typecheck
// （spike tsconfig paths ../_sdk-link/...）与契约测试（expand-command / pi-context 按 import.meta.url 相对
// 解析）依赖；成败落 WorktreeRecord.sdkLinkLinked / sdkLinkNote（strict JSON 无值键不写），失败留痕不阻断；
// junction 在 worktree 内，随 worktree remove 自然消解（不另加断链步骤）。
// 隔离纪律：临时 bare 仓 + 临时检出，伪 SDK 放临时目录，绝不触碰真实主检出与 ~/.pi/agent.worktrees。
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchWorktrees } from "../durable-ext/router-worktree";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { DISPATCH, ENTRY_HIT, makeFixture, opts, outerWorktreePath } from "./support/worktree-testkit";

const { cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

const checkedOutClusterRoot = (f: ReturnType<typeof makeFixture>) =>
	join(outerWorktreePath(f), "git", "github.com", "catlain");

/** 伪 SDK（dist/index.d.ts + package.json——ensureSdkLink 链接性 + 版本双校验需要）+ 主检出 _sdk-link 联接。 */
function seedMainSdkLink(f: ReturnType<typeof makeFixture>): string {
	const fakeSdk = join(f.root, "fake-sdk");
	mkdirSync(join(fakeSdk, "dist"), { recursive: true });
	writeFileSync(join(fakeSdk, "dist", "index.d.ts"), "fake sdk\n", "utf-8");
	writeFileSync(join(fakeSdk, "package.json"), JSON.stringify({ name: "fake-sdk", version: "1.0.0" }), "utf-8");
	symlinkSync(fakeSdk, join(f.root, "_sdk-link"), "junction");
	return fakeSdk;
}

describe("createDispatchWorktrees 的 _sdk-link junction（任务 2.2，design D10）", () => {
	it("检出簇根缺 _sdk-link → 经 sdk-link.mjs 建联接指向主检出 _sdk-link 真实目标；岛仓 record 不写 sdkLink 键", async () => {
		const f = makeFixture();
		const fakeSdk = seedMainSdkLink(f);
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(result.ok).toBe(true);
		const link = join(checkedOutClusterRoot(f), "_sdk-link");
		expect(result.worktrees[0]?.sdkLinkLinked).toBe(true);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(resolve(realpathSync(link))).toBe(resolve(fakeSdk));
		expect(result.worktrees[1]?.sdkLinkLinked).toBeUndefined(); // 外层仓专属字段
	});

	it("已存在联接 → 幂等复用（建立面未被调用）", async () => {
		const f = makeFixture();
		seedMainSdkLink(f);
		// 第一次 create（缺省面）建好联接；二次 create 注入 spy——若实现误重复建，spy 会被调用
		const first = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(first.ok).toBe(true);
		expect(first.worktrees[0]?.sdkLinkLinked).toBe(true);
		const calls: string[] = [];
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, {
			...opts(f),
			symlinkSdkLink: (t: string, p: string) => {
				calls.push(`${t}->${p}`);
			},
		});
		expect(result.ok).toBe(true);
		expect(result.worktrees[0]?.sdkLinkLinked).toBe(true);
		expect(calls).toEqual([]);
	});

	it("建失败留痕不阻断：建立面注入抛错 → ok=true + sdkLinkLinked=false + note 含原因；主检出无 _sdk-link → 留痕不建", async () => {
		const f = makeFixture();
		symlinkSync(f.root, join(f.root, "_sdk-link"), "junction"); // 主检出有 _sdk-link（注入面不真建，目标随意）
		const failed = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, {
			...opts(f),
			symlinkSdkLink: () => {
				throw new Error("injected sdk-link failure");
			},
		});
		expect(failed.ok).toBe(true); // 联接失败不阻断建检出（门禁红按基建缺口留痕重试口径，批 C 消费）
		expect(failed.worktrees[0]).toMatchObject({ sdkLinkLinked: false });
		expect(failed.worktrees[0]?.sdkLinkNote).toContain("injected sdk-link failure");
		const plain = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(makeFixture())); // 新夹具：主检出无 _sdk-link
		expect(plain.ok).toBe(true);
		expect(plain.worktrees[0]).toMatchObject({ sdkLinkLinked: false });
		expect(plain.worktrees[0]?.sdkLinkNote).toContain("主检出无 _sdk-link");
	});

	it("已存在真目录 → 不动留痕（内容保持、sdkLinkLinked=false）", async () => {
		const f = makeFixture();
		const dir = join(checkedOutClusterRoot(f), "_sdk-link");
		// 两段式：先建检出，再预放真目录，二次 create 走复用判据
		const first = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(first.ok).toBe(true);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "keep.txt"), "do not touch\n", "utf-8");
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(result.ok).toBe(true);
		expect(result.worktrees[0]).toMatchObject({ sdkLinkLinked: false });
		expect(result.worktrees[0]?.sdkLinkNote).toContain("非联接");
		expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("do not touch\n");
	});
});
