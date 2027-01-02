// PR 审查流程测试（change durable-pr-review-gate 任务 4.2，批 D1——函数级单元走假面；十类集成测试归批 D2）。
// 断言面：① prReviewCommandInput 四段结构；② 幂等早退四条件；③ 门禁三分支（红 → close + comment +
// reject 痕迹；manual → 留人痕迹；都不进命令）；④ 结算三分支（approve → 合并 + Warning comment + 删
// 远端分支 + approve 痕迹 + ruling 清空 + 返回 true；reject → close（Critical 全文）留 awaiting_merge；
// 无合格裁决 → 留痕不处置）；⑤ 合并执行失败 → 清 ruling 不写 approve 痕迹（design D8 取 (a)）。
// 隔离纪律见 pr-review-gate-testkit 文件头（假面 + 报告目录注入，绝不真实 gh / npm / 写 ~/.pi/durable/）。
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { maybeStartPrReview } from "../durable-ext/router-pr-review-gate";
import { prReviewCommandInput } from "../durable-ext/stage-command-input";
import { RouterDoc } from "../durable-ext/router-doc";
import { setGateRunner } from "../durable-ext/router-pr-gate-seams";
import { setMergeGh, setMergeGit } from "../durable-ext/router-pr-seams";
import { fakeGateRunner, fakeMergeGit } from "./support/pr-review-testkit";
import { context, prRecord } from "./support/pr-reconcile-testkit";
import type { RulingToolArgs } from "./support/ruling-fixtures";
import { dispatchOf } from "./support/router-harness";
import {
	closeReviewFixture,
	fakeApproveMergeGh,
	makeReviewRuntime,
	openReviewFixture,
	presetReviewDispatch,
	REVIEW_FILE,
} from "./support/pr-review-gate-testkit";

/** 开夹具 → 注入审查假面 → fake runtime → 跑 maybeStartPrReview → 关夹具的单源（断言面全集）。 */
async function runReviewCase(options: {
	readonly viewFiles?: readonly string[];
	readonly gateOk?: boolean;
	readonly gateText?: string;
	/** fake handle 写 doc.ruling 的裁决参数（缺省不写 = 无合格裁决路径）。 */
	readonly ruling?: RulingToolArgs;
	/** fake handle 写 findings 文件的内容（缺省不写）。 */
	readonly findings?: object | string;
	readonly mergeError?: string;
	readonly round?: number;
} = {}) {
	const fixture = await openReviewFixture({ viewFiles: options.viewFiles });
	const mergeCalls: string[] = [];
	const mergeGitCalls: string[] = [];
	// 绿态 text 缺省带合法摘要行（check_designs_health 的 0 ERROR / 0 WARN 口径解析对空文本按红——保守）；
	// 红态（gateOk:false）由用例传 gateText 失败文案
	setGateRunner(fakeGateRunner({ ok: options.gateOk !== false, text: options.gateText ?? "== 0 ERROR / 0 WARN" }));
	setMergeGh(fakeApproveMergeGh({ mergeError: options.mergeError, calls: mergeCalls }));
	setMergeGit(fakeMergeGit({ calls: mergeGitCalls }));
	const fake = makeReviewRuntime(fixture.opened, { ruling: options.ruling, findings: options.findings });
	const returned = await maybeStartPrReview(fake.runtime, options.round ?? 2, REVIEW_FILE, context);
	const record = await dispatchOf(fixture.opened, REVIEW_FILE);
	// 报告内容在关夹具前读（隔离目录随 closeReviewFixture rm——existsSync 断言须在删除前）
	const reportPath = record?.prs?.[0]?.review?.reportPath;
	const reportText = reportPath !== undefined && existsSync(reportPath) ? readFileSync(reportPath, "utf-8") : undefined;
	await closeReviewFixture(fixture.opened, fixture.isolation);
	return { ...fake, record, returned, reportText, diffCalls: fixture.diffCalls, mergeCalls, mergeGitCalls };
}

describe("prReviewCommandInput 四段结构（任务 4.1，design D4）", () => {
	it("①语境前缀（PR 清单 + 合并边界声明）＋②STAGE_ROLE_NOTE＋③§2 六条清单＋④GATE_CONTRACT 尾段；diff / findings 路径与条目全文嵌入", () => {
		const text = prReviewCommandInput(
			2,
			"c.md",
			"y",
			"## 条目 c.md\n- 边界：只动 x.md",
			[{ repo: "agent", number: 33, url: "https://x/pr/33", branch: "workbench/c-agent", files: ["docs/a.md"], gate: "== 0 ERROR / 0 WARN", diffPath: "/tmp/d.diff" }],
			"/tmp/f.json",
		);
		for (const part of ["【PR 审查 · 第 2 轮】", "https://x/pr/33", "workbench/c-agent", "docs/a.md", "== 0 ERROR / 0 WARN", "/tmp/d.diff", "写入文件 /tmp/f.json", "workbench/ 前缀", "你不是这份 change 的作者", "只审语义，不审格式", "3. 测试：新增或修改的运行时代码有对应用例", "6. 不审：格式 / 行数 / CRLF / 命名风格 / 提交信息", "## 裁决提交方式", "只动 x.md"]) {
			expect(text).toContain(part);
		}
	});
});

describe("maybeStartPrReview 幂等早退（design D1 + D8）", () => {
	it("四条件各 return false 且零 diff / 命令：分派缺失 / status ≠ awaiting_merge / 无待审 PR / autoMerge 关", async () => {
		const { opened, isolation, diffCalls } = await openReviewFixture();
		const fake = makeReviewRuntime(opened, { ruling: { file: REVIEW_FILE, seq: 1, decision: "approve", reason: "r" } });
		expect(await maybeStartPrReview(fake.runtime, 2, "missing.md", context)).toBe(false); // 分派缺失
		await presetReviewDispatch(opened, { status: "dispatched" as never });
		expect(await maybeStartPrReview(fake.runtime, 2, REVIEW_FILE, context)).toBe(false); // status 不符
		await presetReviewDispatch(opened);
		await opened.harness.commit(async (tx) => { (await tx.doc(RouterDoc)).autoMerge = false; }, context);
		expect(await maybeStartPrReview(fake.runtime, 2, REVIEW_FILE, context)).toBe(false); // autoMerge 关
		await opened.harness.commit(async (tx) => { (await tx.doc(RouterDoc)).autoMerge = undefined; }, context);
		await presetReviewDispatch(opened, { prs: [{ ...prRecord(), review: { verdict: "manual", at: 1 } }] });
		expect(await maybeStartPrReview(fake.runtime, 2, REVIEW_FILE, context)).toBe(false); // 无待审（有痕迹）
		expect(diffCalls).toEqual([]);
		await closeReviewFixture(opened, isolation);
	});
});

describe("门禁分支（design D5；红 / manual 都不进命令）", () => {
	it("红（runner ok:false）：close + comment（失败全文）→ review.reject + gate 摘要；不跑 diff、不提交命令", async () => {
		const { returned, record, submissions, diffCalls, mergeCalls } = await runReviewCase({
			gateOk: false,
			gateText: "doc_static_checks.py 失败（注入）：1 ERROR",
		});
		expect(returned).toBe(false);
		expect(submissions).toEqual([]);
		expect(diffCalls).toEqual([]);
		expect(mergeCalls.some((c) => c.includes("pr close") && c.includes("doc_static_checks"))).toBe(true);
		expect(record?.prs?.[0]?.review).toMatchObject({ verdict: "reject" });
		expect(record?.prs?.[0]?.review?.gate).toContain("doc_static_checks");
	});

	it("manual（files 涉保护路径）：review.manual 痕迹（gate 记原因）、不跑门禁命令、不进审查", async () => {
		const { returned, record, submissions } = await runReviewCase({
			viewFiles: ["git/github.com/catlain/scripts/git-guard/x.py"],
		});
		expect(returned).toBe(false);
		expect(submissions).toEqual([]);
		expect(record?.prs?.[0]?.review).toMatchObject({ verdict: "manual" });
		expect(record?.prs?.[0]?.review?.gate).toContain("保护路径");
	});
});

describe("结算三分支（design D8 / D2）", () => {
	it("绿 + approve（findings 带 Warning）：命令契约 + squash 合并（OID 锁）+ Warning comment + 删远端分支 + approve 痕迹 + ruling 清空 + 返回 true + 报告落盘", async () => {
		const { returned, record, submissions, diffCalls, mergeCalls, mergeGitCalls, reportText } = await runReviewCase({
			ruling: { file: REVIEW_FILE, seq: 1, decision: "approve", reason: "无 Critical，可合。" },
			findings: { verdict: "approve", findings: [{ severity: "Warning", file: "x.md", line: "3", issue: "缺用例", evidence: "无对应测试" }] },
		});
		expect(returned).toBe(true);
		expect(submissions).toHaveLength(1);
		expect(submissions[0]!.requestId).toBe(`router:pr-review:${REVIEW_FILE}:1:2`);
		expect(submissions[0]!.content).toContain("【PR 审查 · 第 2 轮】");
		expect(diffCalls.some((c) => c.startsWith("pr diff https://"))).toBe(true);
		expect(mergeCalls.some((c) => c.includes("pr merge") && c.includes("--match-head-commit"))).toBe(true);
		expect(mergeCalls.some((c) => c.includes("pr comment") && c.includes("缺用例"))).toBe(true);
		expect(mergeGitCalls.some((c) => c.includes("push origin --delete"))).toBe(true);
		const review = record?.prs?.[0]?.review;
		expect(review?.verdict).toBe("approve");
		expect(review?.reportPath).toContain("pr-agent-33-");
		expect(record?.ruling).toBeUndefined();
		expect(reportText).toBeDefined();
		expect(reportText).toContain("verdict：approve");
		expect(reportText).toContain("缺用例");
	});

	it("reject（findings 带 Critical）：close comment 含 Critical 全文 + reject 痕迹 + reportPath + 留 awaiting_merge（不当轮打回）+ 返回 false", async () => {
		const { returned, record, mergeCalls } = await runReviewCase({
			ruling: { file: REVIEW_FILE, seq: 1, decision: "reject", reason: "含 Critical。" },
			findings: { verdict: "reject", findings: [{ severity: "Critical", file: "y.ts", line: "10", issue: "越界改动", evidence: "不在 boundary" }] },
		});
		expect(returned).toBe(false);
		expect(mergeCalls.some((c) => c.includes("pr close") && c.includes("越界改动"))).toBe(true);
		expect(record?.prs?.[0]?.review).toMatchObject({ verdict: "reject" });
		expect(record?.prs?.[0]?.review?.reportPath).toContain("pr-agent-33-");
		expect(record?.status).toBe("awaiting_merge"); // 不当轮打回——留对账 CLOSED 分支接管
		expect(record?.ruling).toBeUndefined();
	});

	it("无合格裁决（纯文本应答）：命令已提交但留痕不处置——PR 保持 open 无痕迹、返回 false", async () => {
		const { returned, record, submissions, reports, mergeCalls } = await runReviewCase({});
		expect(returned).toBe(false);
		expect(submissions).toHaveLength(1); // 命令确已提交
		expect(reports.length).toBeGreaterThan(0); // 留痕
		expect(record?.prs?.[0]?.review).toBeUndefined();
		expect(record?.ruling).toBeUndefined();
		expect(mergeCalls).toEqual([]);
	});
});

describe("合并执行失败（design D8 取 (a)）", () => {
	it("approve 后 pr merge 抛错：清 ruling + 不写 approve 痕迹（note 记失败摘要）+ 返回 false，PR 保持 open 下轮重审", async () => {
		const { returned, record, reports, mergeCalls } = await runReviewCase({
			ruling: { file: REVIEW_FILE, seq: 1, decision: "approve", reason: "无 Critical，可合。" },
			findings: { verdict: "approve", findings: [] },
			mergeError: "gh: HTTP 502（注入）",
		});
		expect(returned).toBe(false);
		expect(mergeCalls.some((c) => c.includes("pr merge"))).toBe(true);
		expect(record?.prs?.[0]?.review).toBeUndefined(); // 不写 approve 痕迹
		expect(record?.prs?.[0]?.note).toContain("合并执行失败");
		expect(record?.ruling).toBeUndefined(); // 同一 commit 清空 ruling
		expect(record?.status).toBe("awaiting_merge");
		expect(reports.some((e) => e.message.includes("合并执行失败"))).toBe(true);
	});
});
