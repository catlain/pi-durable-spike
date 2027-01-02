// createDispatchWorktrees 的主检出 .pi/backlog/ → 检出簇根 .pi/backlog/ 实体镜像用例（change dispatch-worktree-backlog-mirror
// 任务 3.1–3.4，design D2 / D3 / D4 / D5；helper 单源在 support/worktree-testkit.ts，形态照 router-worktree-sdk-link.test.ts）。
// 口径：仅 !reusable（本次实际 worktree add）时镜像，复用检出不调 copyDir、副本不动；成败落外层仓 record
// backlogMirrored / backlogMirrorNote（源缺失不写键；复制抛错 false + note 并在 text 追加留痕行，ok 仍为 true）；岛仓 record 不写键。
// 复制语义（N1）：defaultCopyDir = cpSync 覆盖式合并不预删——副本 = 种子条目 ∪ 检出自带的已跟踪条目；本夹具 origin 无
// .pi/backlog/，故副本恰为种子条目。
// 隔离纪律：临时 bare 仓 + 临时检出，绝不触碰真实主检出与 ~/.pi/agent.worktrees。
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchWorktrees } from "../durable-ext/router-worktree";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { DISPATCH, ENTRY_HIT, makeFixture, opts, outerWorktreePath } from "./support/worktree-testkit";

const { cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

const checkedOutClusterRoot = (f: ReturnType<typeof makeFixture>) =>
	join(outerWorktreePath(f), "git", "github.com", "catlain");
const mainBacklog = (f: ReturnType<typeof makeFixture>) => join(f.mainClusterRoot, ".pi", "backlog");
const checkedOutBacklog = (f: ReturnType<typeof makeFixture>) => join(checkedOutClusterRoot(f), ".pi", "backlog");

/** 主检出 .pi/backlog/ 种 3 个条目文件（一条 in_progress），返回 文件名 → 内容。 */
function seedMainBacklog(f: ReturnType<typeof makeFixture>): Record<string, string> {
	const entries: Record<string, string> = {
		"5e-sdk-link.md": "---\nstatus: in_progress\n---\n条目 5e\n",
		"a1-first.md": "---\nstatus: open\n---\n条目 a1\n",
		"b2-second.md": "---\nstatus: open\n---\n条目 b2\n",
	};
	mkdirSync(mainBacklog(f), { recursive: true });
	for (const [name, content] of Object.entries(entries)) writeFileSync(join(mainBacklog(f), name), content, "utf-8");
	return entries;
}

describe("createDispatchWorktrees 的 .pi/backlog/ 镜像（任务 3.1–3.4，design D2 / D3 / D4 / D5）", () => {
	it("3.1 建检出后检出内 .pi/backlog/ 为真目录、条目数 = 主检出、内容逐字同源；外层仓 backlogMirrored=true，岛仓不写键", async () => {
		const f = makeFixture();
		const seeded = seedMainBacklog(f);
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(result.ok).toBe(true);
		const dest = checkedOutBacklog(f);
		expect(lstatSync(dest).isSymbolicLink()).toBe(false); // 实体目录非 junction / symlink（design D2）
		expect(lstatSync(dest).isDirectory()).toBe(true);
		// 覆盖式合并：fixture origin 无 .pi/backlog/ → 副本恰为 3 个种子条目
		const files = readdirSync(dest).filter((n) => lstatSync(join(dest, n)).isFile()).sort();
		expect(files).toEqual(Object.keys(seeded).sort());
		expect(files).toHaveLength(3);
		for (const [name, content] of Object.entries(seeded)) expect(readFileSync(join(dest, name), "utf-8")).toBe(content);
		expect(result.worktrees[0]).toMatchObject({ backlogMirrored: true });
		expect(result.worktrees[0]?.backlogMirrorNote).toBeUndefined();
		expect(result.worktrees[1]?.backlogMirrored).toBeUndefined(); // 岛仓 record 不写键
		expect(result.text).not.toContain("backlog 镜像");
	});

	it("3.2 主检出无 .pi/backlog/ → 不写键、不建目标目录、ok=true、text 不含镜像留痕", async () => {
		const f = makeFixture(); // 夹具缺省：主检出簇根无 .pi/backlog/
		expect(existsSync(mainBacklog(f))).toBe(false);
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(result.ok).toBe(true);
		expect(existsSync(checkedOutBacklog(f))).toBe(false);
		expect(result.worktrees[0]?.backlogMirrored).toBeUndefined();
		expect(result.worktrees[0]?.backlogMirrorNote).toBeUndefined();
		expect(result.text).not.toContain("backlog 镜像");
		expect(result.text).not.toContain("失败");
	});

	it("3.3 copyDir 注入抛错 → backlogMirrored=false + note 含原因、ok=true、text 含「失败」行", async () => {
		const f = makeFixture();
		seedMainBacklog(f);
		const result = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, {
			...opts(f),
			copyDir: () => {
				throw new Error("injected copy failure");
			},
		});
		expect(result.ok).toBe(true); // 镜像失败不阻断建检出
		expect(result.worktrees[0]).toMatchObject({ backlogMirrored: false });
		expect(result.worktrees[0]?.backlogMirrorNote).toContain("复制失败：");
		expect(result.worktrees[0]?.backlogMirrorNote).toContain("injected copy failure");
		expect(result.worktrees[1]?.backlogMirrored).toBeUndefined();
		const lines = result.text.split("\n").filter((l) => l.includes("失败"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("backlog 镜像未完成");
		expect(lines[0]).toContain(outerWorktreePath(f));
		expect(lines[0]).toContain("injected copy failure");
	});

	it("3.4 复用检出不重镜像：注入 spy copyDir 未被调用、检出内 owner 改动保留、主检出新增条目不出现在副本", async () => {
		const f = makeFixture();
		const seeded = seedMainBacklog(f);
		const first = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, opts(f));
		expect(first.ok).toBe(true);
		expect(first.worktrees[0]).toMatchObject({ backlogMirrored: true });
		// owner 在检出内改一个条目（未提交），主检出源目录再加一条
		const ownerEdit = join(checkedOutBacklog(f), "a1-first.md");
		writeFileSync(ownerEdit, "---\nstatus: in_progress\n---\nowner 改动\n", "utf-8");
		writeFileSync(join(mainBacklog(f), "c3-new.md"), "---\nstatus: open\n---\n主检出新增\n", "utf-8");
		const calls: string[] = [];
		const second = await createDispatchWorktrees(DISPATCH, ENTRY_HIT, {
			...opts(f),
			copyDir: (src, dest) => {
				calls.push(`${src}->${dest}`);
			},
		});
		expect(second.ok).toBe(true);
		expect(calls).toEqual([]); // 复用检出不触发镜像
		expect(readFileSync(ownerEdit, "utf-8")).toBe("---\nstatus: in_progress\n---\nowner 改动\n");
		expect(existsSync(join(checkedOutBacklog(f), "c3-new.md"))).toBe(false);
		expect(readFileSync(join(checkedOutBacklog(f), "b2-second.md"), "utf-8")).toBe(seeded["b2-second.md"]); // 既有条目原样
		expect(second.worktrees[0]?.backlogMirrored).toBeUndefined(); // 复用路径不写键
		expect(second.text).not.toContain("backlog 镜像");
	});
});
