// 合并后收口测试（change durable-router-pr-gate 批 G §6.1 / §6.3；design D11 / D10）。
// 断言面（任务书随批测试 ①②③⑥ 对应）：
// ① quick_fix：work PR 全 merged + route === "quick_fix" → closed + 真实核销（临时 backlog 条目状态
//    closed，核销条目 file 正确）+ closeNote 留痕；
// ② change：prs[] 含 phase === "archive" 的 merged 记录（归档 PR merged / archiveDirect 直推同形态，
//    直推链路在批 F ④ 用例）→ closed + 核销；
// ③ 未全 merged（有 open PR）不收口：状态仍 awaiting_merge、条目不核销、核销与清理零调用；
// ⑥ 核销失败不阻断收口：条目不存在 → 分派仍 closed、closeNote 记两层失败（失败只留痕不阻断，design D11）。
// 时序形态（对齐 pr-reconcile.test.ts 先例）：第一轮入睡 → 预置 awaiting_merge 分派（prs 直接预置终态，
// 不走 gh 查询——open.length === 0 分支直入归档 / 收口判定）→ nextRound → awaitSleepingRound 3 断言。
// 隔离纪律：homedir 重定向（vi.mock node:os——全局层永远不存在，零真实全局读）+ 项目层临时 cwd 夹具
// （executeAdd 造真实条目验证核销条目正确性）；gh / 台账 / 清理走 pr-reconcile-testkit 假面，绝不真实
// gh / fetch / 台账、绝不触碰真实 ~/.pi/agent.worktrees。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, afterAll, describe, expect, it, vi } from "vitest";
import { executeAdd } from "../durable-ext/backlog-engine.js";
import { prRecord, MERGED_AT, MERGE_COMMIT_OID, restorePrReconcileFakes } from "./support/pr-reconcile-testkit";
import type { PiResult } from "../durable-ext/shared";
import type { DispatchRecord } from "../durable-ext/router-doc";
import { RouterDoc } from "../durable-ext/router-doc";
import { context, openRouterHarness, type RouterOpened } from "./support/router-harness";
import { awaitSleepingRound, nextRound } from "./support/router-rotation";
import { tempDirRegistry } from "./support/temp-dir-testkit";
import type { PrRecord } from "../durable-ext/dispatch-record";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const fs = await import("node:fs");
	const path = await import("node:path");
	const home = fs.mkdtempSync(path.join(actual.tmpdir(), "durable-close-merged-home-"));
	return { ...actual, homedir: () => home };
});

const PROGRESS =
	"收口核销夹具条目：验证合并后收口时程序核销挂账条目的行为。本条目不承载任何真实待办，仅由 tests/router-close-merged.test.ts 在临时目录内创建并于用例结束后删除，属纯测试数据，无须任何人处理或跟进。";

const { tempDir, cleanupTempDirs } = tempDirRegistry();

afterEach(cleanupTempDirs);

afterAll(async () => {
	// vi.mock 工厂建的临时 home 不在 temp-dir-testkit 登记内（工厂内不能引用顶层绑定），经被 mock 的 homedir() 取回清理
	const { homedir } = await import("node:os");
	const fs = await import("node:fs");
	fs.rmSync(homedir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** 经真实引擎在临时 cwd 的项目层挂一条条目，返回生成的文件名（核销按它定位——条目 file 正确性的锚点）。 */
function addEntry(cwd: string): string {
	const result = executeAdd(
		{ what: "合并后收口核销用例", progress: PROGRESS, anchors: "tests/router-close-merged.test.ts 夹具", scope: "project" },
		cwd,
	) as PiResult;
	const details = result.details as { fileName?: string } | undefined;
	if (details?.fileName === undefined) throw new Error(`addEntry 失败：${JSON.stringify(result.content)}`);
	return details.fileName;
}

/** 预置一条分派记录（键 = file 自定义，区别于 pr-reconcile-testkit 的 presetDispatch 写死 c.md）。 */
async function presetAwaitingMerge(
	opened: RouterOpened,
	file: string,
	record: Partial<DispatchRecord> & Pick<DispatchRecord, "status">,
): Promise<void> {
	await opened.harness.commit(async (tx) => {
		const d = await tx.doc(RouterDoc);
		d.dispatches[file] = {
			...record,
			ownerConversationId: record.ownerConversationId ?? opened.conversationId,
			anchorTaskId: record.anchorTaskId ?? opened.taskId,
			round: record.round ?? 1,
		};
	}, context);
}

/** 全 merged work PR 记录（终态直预——收口判定只看 prs 终态，不经 gh 查询）。 */
function mergedWorkPr(): PrRecord {
	return { ...prRecord(), state: "merged", mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID };
}

const entryStatusIs = (file: string, status: "open" | "in_progress" | "closed"): boolean =>
	readFileSync(file, "utf-8").includes(`- 状态: ${status}`);

describe("合并后收口 maybeCloseMergedDispatch（批 G §6.1 / §6.3，design D11 / D10）", () => {
	it("① quick_fix 全 merged：closed + 真实核销（临时条目状态 closed，file 正确）+ closeNote 留痕", async () => {
		const cwd = tempDir("durable-close-merged-qf-");
		const file = addEntry(cwd);
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await presetAwaitingMerge(opened, file, {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "quick_fix",
			prs: [mergedWorkPr()],
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches[file];
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.closeNote).toContain("已核销");
		// 核销条目 file 正确：被核销的是本用例夹具条目（临时目录内），状态翻 closed
		expect(entryStatusIs(join(cwd, ".pi", "backlog", file), "closed")).toBe(true);
		await opened.harness.close(context);
	});

	it("② change + archive PR merged：closed + 核销（收口判定要求 prs[] 含 phase archive 的 merged 记录）", async () => {
		const cwd = tempDir("durable-close-merged-chg-");
		const file = addEntry(cwd);
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await presetAwaitingMerge(opened, file, {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "change",
			changeName: "y",
			prs: [mergedWorkPr(), { ...prRecord(), phase: "archive", state: "merged", mergedAt: MERGED_AT, mergeCommit: MERGE_COMMIT_OID }],
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches[file];
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.closeNote).toContain("已核销");
		expect(entryStatusIs(join(cwd, ".pi", "backlog", file), "closed")).toBe(true);
		await opened.harness.close(context);
	});

	it("③ 未全 merged（有 open PR）不收口：awaiting_merge 保持、条目不核销、gh 查询后无写回", async () => {
		const cwd = tempDir("durable-close-merged-open-");
		const file = addEntry(cwd);
		const opened = await openRouterHarness({ cwd });
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await presetAwaitingMerge(opened, file, {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "quick_fix",
			prs: [prRecord()], // state open（假面 fakePrViewGh 缺省 OPEN）
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches[file];
		expect(record).toMatchObject({ status: "awaiting_merge" });
		expect(record?.closeNote).toBeUndefined();
		expect(entryStatusIs(join(cwd, ".pi", "backlog", file), "closed")).toBe(false);
		await opened.harness.close(context);
	});

	it("⑥ 核销失败不阻断收口：条目不存在 → 分派仍 closed、closeNote 记两层失败", async () => {
		const cwd = tempDir("durable-close-merged-missing-");
		const opened = await openRouterHarness({ cwd }); // 临时 backlog 为空：两层都不存在
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		await presetAwaitingMerge(opened, "c.md", {
			status: "awaiting_merge",
			reportSeq: 1,
			route: "quick_fix",
			prs: [mergedWorkPr()],
		});
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 3);
		const record = (await opened.harness.snapshot(RouterDoc, context))?.dispatches["c.md"];
		expect(record).toMatchObject({ status: "closed" });
		expect(record?.closeNote).toContain("项目层：核销失败");
		expect(record?.closeNote).toContain("全局层：核销失败");
		await opened.harness.close(context);
	});
});
