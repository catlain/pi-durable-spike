// 合并后归档流程测试（change durable-router-pr-gate 批 F §5.1–§5.3；design D9；批 G ⑥⑦ 同步收口语义）。
// 断言面（任务书随批测试 ①–⑦ 对应）：① 归档检出：work PR 全 merged + route change → 外层仓 worktree 上
// fetch + switch -c workbench/<id>-archive origin/main（stub git 记录入参）；② 归档命令触发：
// router:archive:<file>:<seq>:<round> 提交 /opsx-archive 展开文本，approve → push 归档分支 + gh pr create →
// prs[] 增 phase archive → 仍 awaiting_merge；未提交合格裁决 → 留痕不处置；③ reject / ask_user →
// router:archive-rejected 投回 owner + M1 打回重置（note 留痕 → 清 prs[] → dispatched）；
// ④ archiveDirect：git push origin HEAD:main → prs[] 增 archive state merged（note 直推）→ 批 G 收口；
// ⑤ push 被拒 → router:archive-failed 投回 router + 留痕，分派仍 awaiting_merge；⑥ quick_fix 不进归档、
// 批 G 6.3 同轮直接收口；⑦ archive 记录已存在不重复触发（幂等）、批 G 收口照走；⑧ 归档检出失败 → 留痕重试。
// 打回重置后的重请示链路（真实派单拿带回报写侧的 owner）在 router-archive-reset.test.ts（批 F 返修
// 拆分：夹具形态不同——本文件走 runArchiveRound 单源，那边走 scanSubmission 派单链路）。
// 时序形态（runArchiveRound 用例单源）：第一轮入睡 → 预置 awaiting_merge 分派（全 merged work PR）→
// 覆盖注入定制假面 → nextRound → awaitSleepingRound 3 断言。隔离纪律：夹具默认注入假接缝，绝不真实
// gh / fetch / push / 台账、绝不触碰真实 ~/.pi/agent.worktrees。
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchWorktreeRoot } from "../durable-ext/paths";
import { ARCHIVE_BRANCH, ARCHIVE_URL, fakeArchiveGh, fakeArchiveGit, runArchiveRound } from "./support/archive-gate-testkit";
import { context, MERGED_AT, MERGE_COMMIT_OID, prRecord, restorePrReconcileFakes, REPO_ROOT } from "./support/pr-reconcile-testkit";
import { dispatchOf } from "./support/router-harness";
import { ARCHIVE_APPROVE, ARCHIVE_ASK_USER, ARCHIVE_REJECT, RULING_MALFORMED } from "./support/ruling-fixtures";

afterEach(() => {
	vi.restoreAllMocks();
	restorePrReconcileFakes();
});

/** 外层仓 worktree 检出路径（与生产同一 dispatchWorktreeRoot 派生——纯字符串无 IO，不碰真实目录）。 */
const WT_PATH = dispatchWorktreeRoot("c");

describe("合并后归档 maybeStartArchiveFlow（批 F §5，design D9）", () => {
	it("①② approve 全链路：fetch + switch -c（基点 origin/main、cwd = 外层仓 worktree）→ 归档命令 → push + gh pr create → prs[] 增 archive open、仍 awaiting_merge", async () => {
		const gitCalls: string[] = [];
		const ghCalls: string[] = [];
		const { opened } = await runArchiveRound({ ruling: ARCHIVE_APPROVE(), gitCalls, ghCalls });
		// ① 归档检出：fetch + switch -c，在分派的外层仓 worktree path 上执行；基点 origin/main
		expect(gitCalls).toContainEqual(`fetch origin@${WT_PATH}`);
		expect(gitCalls).toContainEqual(`switch -c ${ARCHIVE_BRANCH} origin/main@${WT_PATH}`);
		// ② approve → push 归档分支 + gh pr create（cwd = 外层仓 worktree、--base main、--head 归档分支）
		expect(gitCalls).toContainEqual(`push -u origin ${ARCHIVE_BRANCH}@${WT_PATH}`);
		expect(ghCalls.some((call) => call.startsWith(`pr create --base main --head ${ARCHIVE_BRANCH}`))).toBe(true);
		// 归档命令提交（requestId router:archive:<file>:<seq>:<round>）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:archive:c.md:1:2", context)).toBeDefined();
		// prs[] 增 archive open 记录；status 仍 awaiting_merge、ruling 已清空
		const record = await dispatchOf(opened, "c.md");
		expect(record?.status).toBe("awaiting_merge");
		expect(record?.ruling).toBeUndefined();
		expect(record?.prs?.find((pr) => pr.phase === "archive")).toMatchObject({
			phase: "archive", state: "open", url: ARCHIVE_URL, branch: ARCHIVE_BRANCH, repo: "agent", repoRoot: REPO_ROOT,
		});
		expect(record?.note).toContain("归档命令已通过");
		await opened.harness.close(context);
	});

	it("① 分支已存在（重试 / 崩溃重放）：switch 不带 -c；approve 处置照常", async () => {
		const gitCalls: string[] = [];
		const { opened } = await runArchiveRound({
			ruling: ARCHIVE_APPROVE(),
			gitCalls,
			git: fakeArchiveGit({ calls: gitCalls, branchExists: true }),
			gh: fakeArchiveGh(),
		});
		expect(gitCalls).toContainEqual(`switch ${ARCHIVE_BRANCH}@${WT_PATH}`);
		expect(gitCalls.some((call) => call.startsWith("switch -c"))).toBe(false);
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs?.some((pr) => pr.phase === "archive" && pr.state === "open")).toBe(true);
		await opened.harness.close(context);
	});

	it("③ reject：router:archive-rejected 投回 owner、M1 打回重置（note 留痕旧 PR 与理由 → 清 prs[]）→ dispatched；不 push 不提 PR", async () => {
		const gitCalls: string[] = [];
		const ghCalls: string[] = [];
		const { opened } = await runArchiveRound({ ruling: ARCHIVE_REJECT(), gitCalls, ghCalls });
		const record = await dispatchOf(opened, "c.md");
		// M1 打回重置（design D9 补段）：分派回 dispatched、prs 清空
		expect(record).toMatchObject({ status: "dispatched" });
		expect(record?.prs).toBeUndefined();
		expect(record?.ruling).toBeUndefined();
		expect(record?.note).toContain("打回重置");
		expect(record?.note).toContain("spec sync 未做全"); // reject 理由留痕
		// 打回 owner（先投递后 commit；requestId router:archive-rejected:<file>:<seq>:<round>）
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:archive-rejected:c.md:1:2", context)).toBeDefined();
		// 不 push 归档分支、不提 PR（gitCalls 只有 fetch / symbolic-ref / rev-parse / switch）
		expect(gitCalls.some((call) => call.startsWith("push"))).toBe(false);
		expect(ghCalls).toEqual([]);
		await opened.harness.close(context);
	});

	it("② ask_user：同 reject 打回重置——reason 带 question、分派回 dispatched、prs 清空", async () => {
		const { opened } = await runArchiveRound({ ruling: ARCHIVE_ASK_USER() });
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "dispatched" });
		expect(record?.prs).toBeUndefined();
		expect(record?.ruling).toBeUndefined();
		expect(record?.note).toContain("打回重置");
		expect(record?.note).toContain("挂账核销未完成"); // question 文本随 reason 留痕
		const ownerId = record!.ownerConversationId;
		expect(await opened.storage.submissionByRequest(ownerId, "router:archive-rejected:c.md:1:2", context)).toBeDefined();
		await opened.harness.close(context);
	});

	it("④ archiveDirect：git push origin HEAD:main → prs[] 增 archive state merged（note 留痕直推）；无 gh pr create", async () => {
		const gitCalls: string[] = [];
		const ghCalls: string[] = [];
		const { opened } = await runArchiveRound({ ruling: ARCHIVE_APPROVE(), gitCalls, ghCalls, archiveDirect: true });
		expect(gitCalls).toContainEqual(`push origin HEAD:main@${WT_PATH}`);
		expect(ghCalls).toEqual([]);
		const record = await dispatchOf(opened, "c.md");
		const archive = record?.prs?.find((pr) => pr.phase === "archive");
		expect(archive).toMatchObject({ phase: "archive", state: "merged", branch: ARCHIVE_BRANCH, repo: "agent" });
		expect(archive?.note).toContain("archiveDirect 直推");
		expect(archive?.url).toBeUndefined();
		expect(record).toMatchObject({ status: "closed" }); // 批 G 6.1：archiveDirect 直推成功 = 事项完成 → 程序收口
		expect(record?.worktrees).toBeUndefined(); // 同轮清理（design D11）
		await opened.harness.close(context);
	});

	it("⑤ archiveDirect push 被拒：router:archive-failed 投回 router、note 留痕、分派仍 awaiting_merge", async () => {
		const { opened } = await runArchiveRound({
			ruling: ARCHIVE_APPROVE(),
			archiveDirect: true,
			git: fakeArchiveGit({ pushError: "remote: error: GH006: Protected branch update failed（注入）" }),
			gh: fakeArchiveGh(),
		});
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.ruling).toBeUndefined();
		expect(record?.note).toContain("归档产物推送失败");
		expect(record?.prs?.some((pr) => pr.phase === "archive")).toBe(false);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:archive-failed:c.md:1:2", context)).toBeDefined();
		await opened.harness.close(context);
	});

	it("⑥ quick_fix route：work PR 全 merged 不进归档（无 fetch、无归档命令），批 G 6.3 同轮直接收口", async () => {
		const gitCalls: string[] = [];
		const { opened } = await runArchiveRound({ ruling: ARCHIVE_APPROVE(), gitCalls, overrides: { route: "quick_fix" } });
		expect(gitCalls).toEqual([]);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:archive:c.md:1:2", context)).toBeUndefined();
		const record = await dispatchOf(opened, "c.md");
		// 批 G 6.3：quick_fix 无归档步骤，全 merged 直接收口 + 核销留痕 + 同轮清理（不进归档的断言不变）
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.closeNote).toBeDefined();
		expect(record?.worktrees).toBeUndefined();
		expect(record?.prs?.some((pr) => pr.phase === "archive")).toBe(false);
		await opened.harness.close(context);
	});

	it("⑦ prs[] 已有 archive 记录（archive PR merged）：不重复触发归档（幂等），批 G 收口照走", async () => {
		const gitCalls: string[] = [];
		const { opened } = await runArchiveRound({
			ruling: ARCHIVE_APPROVE(),
			gitCalls,
			overrides: {
				prs: [
					{ ...prRecord(), state: "merged", mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID },
					{ repo: "agent", repoRoot: REPO_ROOT, branch: ARCHIVE_BRANCH, phase: "archive", state: "merged", url: ARCHIVE_URL, mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID },
				],
			},
		});
		expect(gitCalls).toEqual([]);
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:archive:c.md:1:2", context)).toBeUndefined();
		const record = await dispatchOf(opened, "c.md");
		expect(record?.prs).toHaveLength(2); // 原样保留，未追加第二条 archive 记录；收口不清 prs
		expect(record).toMatchObject({ status: "closed" }); // 批 G 6.1：archive PR 全 merged = 收口条件满足
		expect(record?.worktrees).toBeUndefined(); // 同轮清理（design D11）
		await opened.harness.close(context);
	});

	it("⑧ 归档检出失败（fetch 抛错）：留痕、无归档命令、分派仍 awaiting_merge（下一轮对账重试）", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const { opened } = await runArchiveRound({
			ruling: ARCHIVE_APPROVE(),
			git: fakeArchiveGit({ fetchError: "fatal: Could not read from remote repository（注入）" }),
			gh: fakeArchiveGh(),
		});
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:archive:c.md:1:2", context)).toBeUndefined();
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs?.some((pr) => pr.phase === "archive")).toBe(false);
		expect(consoleError).toHaveBeenCalled();
		await opened.harness.close(context);
	});

	it("② 未提交合格裁决（纯文本应答）：留痕、无处置写回、prs 原样、分派仍 awaiting_merge", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const gitCalls: string[] = [];
		const { opened } = await runArchiveRound({ ruling: RULING_MALFORMED, gitCalls });
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.prs?.some((pr) => pr.phase === "archive")).toBe(false);
		expect(record?.ruling).toBeUndefined();
		expect(consoleError).toHaveBeenCalled();
		// 归档命令确已提交（未提交合格裁决是裁决面问题，不是触发面问题）
		expect(await opened.storage.submissionByRequest(opened.conversationId, "router:archive:c.md:1:2", context)).toBeDefined();
		expect(gitCalls.some((call) => call.startsWith("push"))).toBe(false);
		await opened.harness.close(context);
	});
});
