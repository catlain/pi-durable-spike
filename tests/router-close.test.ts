// done 收口核销挂账条目测试（change durable-router-owner-worker 批 O；5.1 run4 实证：owner 回报 done 后分派 closed
// 但条目仍 open——OWNER_INSTRUCTIONS 对关闭条目零提及、程序收口只关分派记录）。断言面对齐
// specs/durable-router-orchestration：
// - 单元（router-close.ts）：层级按存在性判定——项目层 / 全局层各核销一例；幂等（已 closed 不改写）；条目不存在
//   → 两层各留一条失败、不抛错；
// - 集成（durable-router-pr-gate 批 D §3.4：approve 改走 PR 门禁——不再提交即收口）：owner done →
//   publisher 成功 → awaiting_merge + prs 写回，条目不核销（无 closeNote）；核销改在合并后收口触发（批 F §5），
//   核销链路的单元覆盖保留在本文件单元段。
// 隔离纪律：全局层目录由 backlog-engine.js（模块加载期）/ scan-input.ts（调用期）取 homedir()——vi.mock("node:os")
// 把 homedir 指到临时目录（vi.mock 自动提升、先于被测模块导入；工厂内只用动态 import，不引用本文件顶层绑定）；
// 项目层用临时 cwd 经 openRouterHarness({ cwd })；publisher 为 openRouterHarness 默认注入的假实现。
// 临时目录删除带重试（Windows 杀软延迟删除 → ENOTEMPTY，Design Note 陷阱）。
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, afterAll, describe, expect, it, vi } from "vitest";
import { executeAdd } from "../durable-ext/backlog-engine.js";
import { closeDispatchedEntry, entryScopes } from "../durable-ext/router-close";
import type { PiResult } from "../durable-ext/shared";
import { dispatchThenApprovePublish } from "./support/done-flow";
import { makeGitBacklogEntry } from "./support/git-fixture";
import { context, dispatchOf, openRouterHarness } from "./support/router-harness";
import { tempDirRegistry } from "./support/temp-dir-testkit";

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const fs = await import("node:fs");
	const path = await import("node:path");
	const home = fs.mkdtempSync(path.join(actual.tmpdir(), "durable-close-home-"));
	return { ...actual, homedir: () => home };
});

const PROGRESS =
	"单元夹具条目：验证 done 收口时程序核销挂账条目的层级判定与幂等行为。本条目不承载任何真实待办，仅由 tests/router-close.test.ts 在临时目录内创建并于用例结束后删除，属纯测试数据，无须任何人处理或跟进。";

/** 临时目录登记（实现单源 tests/support/temp-dir-testkit.ts，afterEach 统一清理）。 */
const { tempDir, cleanupTempDirs } = tempDirRegistry();

/** 经真实引擎挂一条条目，返回生成的文件名（项目层 / 全局层）。 */
function addEntry(cwd: string, scope: "project" | "global" = "project"): string {
	const result = executeAdd(
		{ what: "done 收口核销用例", progress: PROGRESS, anchors: "tests/router-close.test.ts 单元夹具", scope },
		cwd,
	) as PiResult;
	const details = result.details as { fileName?: string } | undefined;
	if (details?.fileName === undefined) throw new Error(`addEntry 失败：${JSON.stringify(result.content)}`);
	return details.fileName;
}

/** 直接落一条最小条目文件（文件名须与夹具分类 JSON 一致，executeAdd 生成不了指定名；供单元外的特殊用例）。 */
const entryStatusIs = (file: string, status: "open" | "in_progress" | "closed"): boolean =>
	readFileSync(file, "utf-8").includes(`- 状态: ${status}`);

afterEach(cleanupTempDirs);

afterAll(async () => {
	// vi.mock 工厂建的全局层临时 home 不在临时目录登记（temp-dir-testkit）内（工厂内不能引用本文件顶层绑定），经被 mock 的 homedir() 取回清理
	const { homedir } = await import("node:os");
	rmSync(homedir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("router-close：done 收口核销挂账条目（单元）", () => {
	it("项目层条目：按存在性判为 project 层核销为 closed；再次核销幂等、文件不改写", () => {
		const cwd = tempDir("durable-close-project-");
		const fileName = addEntry(cwd);
		const file = join(cwd, ".pi", "backlog", fileName);
		expect(entryScopes(cwd, fileName)).toEqual(["project"]);
		const first = closeDispatchedEntry(cwd, fileName);
		expect(first).toHaveLength(1);
		expect(first[0]).toMatchObject({ scope: "project", ok: true });
		expect(first[0]?.text).toContain("已核销");
		expect(entryStatusIs(file, "closed")).toBe(true);
		const closedContent = readFileSync(file, "utf-8");
		const second = closeDispatchedEntry(cwd, fileName);
		expect(second[0]).toMatchObject({ scope: "project", ok: true });
		expect(second[0]?.text).toContain("已是 closed");
		expect(readFileSync(file, "utf-8")).toBe(closedContent);
	});

	it("全局层条目：按存在性判为 global 层核销（executeClose 不跨层回退，层级判定是必要前提）", async () => {
		const cwd = tempDir("durable-close-global-caller-");
		const fileName = addEntry(cwd, "global");
		const globalHome = (await import("node:os")).homedir();
		const file = join(globalHome, ".pi", "agent", "backlog", fileName);
		expect(entryScopes(cwd, fileName)).toEqual(["global"]);
		const outcomes = closeDispatchedEntry(cwd, fileName);
		expect(outcomes).toEqual([expect.objectContaining({ scope: "global", ok: true })]);
		expect(entryStatusIs(file, "closed")).toBe(true);
	});

	it("条目不存在：两层各试一次、各留一条失败，不抛错（失败不阻断调用方流程；核销链路见 closeApprovedDispatch）", () => {
		const cwd = tempDir("durable-close-missing-");
		const outcomes = closeDispatchedEntry(cwd, "20990101-000000-zz.md");
		expect(outcomes.map((outcome) => outcome.scope)).toEqual(["project", "global"]);
		expect(outcomes.every((outcome) => !outcome.ok)).toBe(true);
		for (const outcome of outcomes) expect(outcome.text).not.toBe("");
	});
});

describe("gate 相位 done 完成检查（集成：owner done → approve+提交+PR → awaiting_merge，不收口不核销）", () => {
	it("approve → publisher 成功 → awaiting_merge + prs 写回（phase work）；条目不核销（无 closeNote，合并后收口归批 F）", async () => {
		const cwd = tempDir("durable-close-harness-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const opened = await dispatchThenApprovePublish(cwd, "c.md", entryPath);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({
			status: "awaiting_merge",
			reportSeq: 1,
			note: "已修复",
			gate: { kind: "done" },
		});
		// awaiting_merge 写回完成清空待处置裁决（design D17）；owner 的回报摘要保留在 note
		expect(record?.ruling).toBeUndefined();
		// prs 写回（phase work / state open，假 publisher 夹具记录）；提交留痕在 commit
		expect(record?.prs).toEqual([
			expect.objectContaining({ phase: "work", state: "open", repo: "agent" }),
		]);
		expect(record?.commit).toMatchObject({ files: [entryPath], message: "test: 快速修复落地" });
		expect(record?.commit?.result).toBeTruthy();
		// 不收口不核销：无 closeNote（design D6：approve 后不再 closeApprovedDispatch）；条目非 closed
		//（dispatch 相位对账补翻后为 in_progress——批 T design D16 ⑤；核销归合并后收口，批 F §5）
		expect(record?.closeNote).toBeUndefined();
		expect(entryStatusIs(entryPath, "closed")).toBe(false);
		expect(entryStatusIs(entryPath, "in_progress") || entryStatusIs(entryPath, "open")).toBe(true);
		await opened.harness.close(context);
	});
});
