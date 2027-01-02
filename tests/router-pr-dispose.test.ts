// 合并 / 关闭处置执行面测试（change durable-pr-review-gate 任务 3.3；配套 durable-ext/router-pr-dispose.ts）。
// 断言面（design D9 / spec「审查 approve 且门禁绿自动合并」③ 处置段）：命令形态断言——
// - squash：view 重取 headRefOid → merge `--squash --match-head-commit <oid>`，且合并命令不带 --delete-branch；
// - head OID 锁：重取 OID ≠ 期望 OID → 拒绝合并不执行 merge（防对账后 head 前进，design D8 失败口径）；
// - close / comment / 删远端分支：命令形态逐一断言（`pr close --comment` / `pr comment --body` /
//   `push origin --delete`）。
// 隔离纪律（任务书硬约束）：gh / git 全走 pr-review-testkit 假面（fakeMergeGh / fakeMergeGit 记录
// args 串），绝不真实执行 gh / git。
import { afterEach, describe, expect, it } from "vitest";
import { closePr, commentPr, deleteRemoteBranch, mergePrSquash } from "../durable-ext/router-pr-dispose";
import { setMergeGh, setMergeGit } from "../durable-ext/router-pr-seams";
import { fakeMergeGh, fakeMergeGit, SPIKE_REPO_ROOT, SPIKE_WT_PATH, spikePr } from "./support/pr-review-testkit";

afterEach(() => {
	setMergeGh(undefined);
	setMergeGit(undefined);
});

describe("mergePrSquash · head OID 锁 + squash 命令形态（design D9）", () => {
	it("view 重取 headRefOid 与期望一致 → pr merge --squash --match-head-commit <oid>，不带 --delete-branch", async () => {
		const calls: string[] = [];
		setMergeGh(fakeMergeGh({ calls, stdout: '{"headRefOid":"abc123"}' }));
		const result = await mergePrSquash({
			url: spikePr().url!,
			expectedHeadOid: "abc123",
			repoRoot: SPIKE_REPO_ROOT,
		});
		// fakeMergeGh 单 stdout 形态：view 与 merge 调用共返预设 stdout——merge 成功 text = 该 stdout 原文
		expect(result).toEqual({ ok: true, headOid: "abc123", text: '{"headRefOid":"abc123"}' });
		expect(calls).toEqual([
			`pr view ${spikePr().url!} --json headRefOid`,
			`pr merge ${spikePr().url!} --squash --match-head-commit abc123`,
		]);
		expect(calls[1]).not.toContain("--delete-branch");
	});

	it("重取 head OID 与期望不一致（对账后 head 前进）→ 拒绝合并：只有 view 调用，ok:false", async () => {
		const calls: string[] = [];
		setMergeGh(fakeMergeGh({ calls, stdout: '{"headRefOid":"moved999"}' }));
		const result = await mergePrSquash({
			url: spikePr().url!,
			expectedHeadOid: "abc123",
			repoRoot: SPIKE_REPO_ROOT,
		});
		expect(result.ok).toBe(false);
		expect(result.headOid).toBe("moved999");
		expect(result.text).toContain("head OID 不匹配");
		expect(calls).toEqual([`pr view ${spikePr().url!} --json headRefOid`]);
	});

	it("view 输出缺 headRefOid（非 JSON / 空输出）→ ok:false 不执行 merge", async () => {
		const calls: string[] = [];
		setMergeGh(fakeMergeGh({ calls, stdout: "not-json" }));
		const result = await mergePrSquash({
			url: spikePr().url!,
			expectedHeadOid: "abc123",
			repoRoot: SPIKE_REPO_ROOT,
		});
		expect(result.ok).toBe(false);
		expect(calls).toEqual([`pr view ${spikePr().url!} --json headRefOid`]);
	});

	it("merge 命令执行抛错 → ok:false + 错误全文留痕（describeError 形态）", async () => {
		setMergeGh(fakeMergeGh({ stdout: '{"headRefOid":"abc123"}', error: "gh: HTTP 502" }));
		const result = await mergePrSquash({
			url: spikePr().url!,
			expectedHeadOid: "abc123",
			repoRoot: SPIKE_REPO_ROOT,
		});
		expect(result.ok).toBe(false);
		expect(result.text).toContain("gh: HTTP 502");
	});
});

describe("closePr / commentPr · gh 命令形态（design D9）", () => {
	it("closePr：pr close <url> --comment <text>", async () => {
		const calls: string[] = [];
		setMergeGh(fakeMergeGh({ calls }));
		const result = await closePr({ url: spikePr().url!, comment: "Critical: 逐条理由", repoRoot: SPIKE_REPO_ROOT });
		expect(result).toEqual({ ok: true, text: "closed" });
		expect(calls).toEqual([`pr close ${spikePr().url!} --comment Critical: 逐条理由`]);
	});

	it("closePr 抛错 → ok:false + 错误全文", async () => {
		setMergeGh(fakeMergeGh({ error: "gh: not found" }));
		const result = await closePr({ url: spikePr().url!, comment: "x", repoRoot: SPIKE_REPO_ROOT });
		expect(result.ok).toBe(false);
		expect(result.text).toContain("gh: not found");
	});

	it("commentPr：pr comment <url> --body <text>", async () => {
		const calls: string[] = [];
		setMergeGh(fakeMergeGh({ calls }));
		const result = await commentPr({ url: spikePr().url!, body: "Warning 原文留痕", repoRoot: SPIKE_REPO_ROOT });
		expect(result).toEqual({ ok: true, text: "commented" });
		expect(calls).toEqual([`pr comment ${spikePr().url!} --body Warning 原文留痕`]);
	});

	it("commentPr 抛错 → ok:false + 错误全文", async () => {
		setMergeGh(fakeMergeGh({ error: "gh: network" }));
		const result = await commentPr({ url: spikePr().url!, body: "x", repoRoot: SPIKE_REPO_ROOT });
		expect(result.ok).toBe(false);
		expect(result.text).toContain("gh: network");
	});
});

describe("deleteRemoteBranch · git 命令形态（design D9：删远端分支走 git 面）", () => {
	it("push origin --delete <branch>（git 面；不带 --delete-branch 的合并命令与此分离）", async () => {
		const calls: string[] = [];
		setMergeGit(fakeMergeGit({ calls }));
		const result = await deleteRemoteBranch({ branch: spikePr().branch, wtPath: SPIKE_WT_PATH });
		expect(result.ok).toBe(true);
		expect(calls).toEqual(["push origin --delete workbench/c1-pi-durable-spike"]);
	});

	it("push 抛错 → ok:false + 错误全文", async () => {
		setMergeGit(fakeMergeGit({ error: "git: remote ref does not exist" }));
		const result = await deleteRemoteBranch({ branch: spikePr().branch, wtPath: SPIKE_WT_PATH });
		expect(result.ok).toBe(false);
		expect(result.text).toContain("git: remote ref does not exist");
	});
});
