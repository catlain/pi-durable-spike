// _sdk-link junction 就位后接审查链路（change durable-pr-review-gate 任务 4.3 十类集成第十类——「即 2.2
// 用例接审查链路验证门禁不假阳」；形态由 worktree-testkit（真 git worktree 检出）与
// router-worktree-sdk-link.test.ts（junction 形态实证）组装：检出簇根建 junction → spike PR 走门禁分支 1
// （npm run typecheck && npm test，跑点 = 检出）→ 绿后进审查 → approve 合并）。
// 门禁不假阳的实证口径：junction 在检出簇根就位（typecheck 的 tsconfig paths 解析前提，lstat + realpath
// 断言）+ 门禁 runner 被以该检出为 cwd 调用（npm 两命令形态）。runner 走假面不真跑 npm——真跑的时长
// 预算与结论记 apply-log（临时检出无 node_modules，真跑必假红，夹具口径以「解析前提就位」为界）。
// 隔离纪律：临时 bare 仓 + 临时检出 + 伪 SDK，绝不触碰真实主检出与 ~/.pi/agent.worktrees。
import { lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dispatchOf } from "./support/router-harness";
import { runReviewRound } from "./support/pr-review-round";
import { makeCheckout, makeFixture, type Fixture } from "./support/worktree-testkit";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import { prRecord } from "./support/pr-reconcile-testkit";
import { REVIEW_APPROVE } from "./support/ruling-fixtures";
import { context } from "./support/pr-reconcile-testkit";

const { cleanupTempDirs } = tempDirRegistry();
afterEach(cleanupTempDirs);

/** 伪 SDK（dist/index.d.ts + package.json——ensureSdkLink 链接性 + 版本双校验所需形态）+ 主检出 _sdk-link。 */
function seedMainSdkLink(f: Fixture): string {
	const fakeSdk = join(f.root, "fake-sdk");
	mkdirSync(join(fakeSdk, "dist"), { recursive: true });
	writeFileSync(join(fakeSdk, "dist", "index.d.ts"), "fake sdk\n", "utf-8");
	writeFileSync(join(fakeSdk, "package.json"), JSON.stringify({ name: "fake-sdk", version: "1.0.0" }), "utf-8");
	symlinkSync(fakeSdk, join(f.root, "_sdk-link"), "junction");
	return fakeSdk;
}

describe("检出簇根 _sdk-link junction 接审查链路（任务 4.3 第十类，门禁不假阳）", () => {
	it("junction 就位 + spike PR 门禁以检出为 cwd 跑（typecheck + test 两命令）→ 绿后 approve 合并", async () => {
		const f = makeFixture();
		const fakeSdk = seedMainSdkLink(f);
		const worktreeRoot = tempDirRegistry().tempDir("sdk-link-review-");
		const outerWt = makeCheckout(f.mainRepoRoot, worktreeRoot, "d1");
		// 检出簇根与岛仓检出（真实拓扑：岛仓检出挂在外层仓检出的簇根路径下——worktree-testkit.islandWorktreePath 同构）
		const checkoutClusterRoot = join(outerWt, "git", "github.com", "catlain");
		const spikeWt = makeCheckout(f.islandCheckout, checkoutClusterRoot, "d1-spike", "workbench/d1-pi-durable-spike");
		// junction（形态同 2.2 用例产物：symlinkSync junction 指向主检出 _sdk-link 真实目标）
		symlinkSync(fakeSdk, join(checkoutClusterRoot, "_sdk-link"), "junction");
		const link = join(checkoutClusterRoot, "_sdk-link");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(resolve(realpathSync(link))).toBe(resolve(fakeSdk));

		const spikePr = {
			...prRecord(),
			repo: "pi-durable-spike",
			repoRoot: f.islandCheckout,
			url: "https://github.com/catlain/pi-durable-spike/pull/21",
			number: 21,
		};
		const { opened, isolation, lifecycle, gateCalls } = await runReviewRound({
			prs: [spikePr],
			overrides: { worktrees: [{ repoRoot: f.islandCheckout, path: spikeWt, branch: "workbench/d1-pi-durable-spike" }] },
			ruling: REVIEW_APPROVE(1),
			findings: { verdict: "approve", findings: [] },
		});
		// 门禁分支 1（design D5）：npm run typecheck 绿才 npm test——两命令、跑点 = spike 检出
		expect(gateCalls.map((c) => c.command)).toEqual(["npm", "npm"]);
		expect(gateCalls[0]?.args).toBe("run typecheck");
		expect(gateCalls[1]?.args).toBe("test");
		expect(gateCalls.every((c) => c.cwd === spikeWt)).toBe(true);
		// 门禁绿 → 审查 approve → 合并 → 复调翻 merged（门禁不假阳：绿是解析前提就位下的真实判定链）
		expect(lifecycle.merged).toBe(true);
		const record = await dispatchOf(opened, "c.md");
		const pr = record?.prs?.[0];
		expect(pr).toMatchObject({ state: "merged" });
		expect(pr && "review" in pr).toBe(false);
		await opened.harness.close(context);
		isolation.restore();
	});
});
