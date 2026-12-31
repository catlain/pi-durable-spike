// done 收口核销挂账条目测试（change durable-router-owner-worker 批 O；5.1 run4 实证：owner 回报 done 后分派 closed
// 但条目仍 open——OWNER_INSTRUCTIONS 对关闭条目零提及、程序收口只关分派记录）。断言面对齐
// specs/durable-router-orchestration「owner 报完成则收口分派记录」：
// - 单元（router-close.ts）：层级按存在性判定——项目层 / 全局层各核销一例；幂等（已 closed 不改写）；条目不存在
//   → 两层各留一条失败、不抛错；
// - 集成（gate 相位 ①）：owner done → 分派置 closed 的同一处条目被核销、closeNote 留痕、owner 的 note 不被覆盖；
//   核销失败不阻断收口；router 会话零模型调用。
// 隔离纪律：全局层目录由 backlog-engine.js（模块加载期）/ scan-input.ts（调用期）取 homedir()——vi.mock("node:os")
// 把 homedir 指到临时目录（vi.mock 自动提升、先于被测模块导入；工厂内只用动态 import，不引用本文件顶层绑定）；
// 项目层用临时 cwd 经 openRouterHarness({ cwd })。临时目录删除带重试（Windows 杀软延迟删除 → ENOTEMPTY，Design Note 陷阱）。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, afterAll, describe, expect, it, vi } from "vitest";
import { executeAdd } from "../durable-ext/backlog-engine.js";
import { closeDispatchedEntry, entryScopes } from "../durable-ext/router-close";
import type { PiResult } from "../durable-ext/shared";
import { dispatchThenApproveClose } from "./support/done-flow";
import { lastCommitSubject, makeGitBacklogEntry } from "./support/git-fixture";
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
const entryStatusIs = (file: string, status: "open" | "closed"): boolean =>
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

	it("条目不存在：两层各试一次、各留一条失败，不抛错（不阻断分派收口由集成用例断言）", () => {
		const cwd = tempDir("durable-close-missing-");
		const outcomes = closeDispatchedEntry(cwd, "20990101-000000-zz.md");
		expect(outcomes.map((outcome) => outcome.scope)).toEqual(["project", "global"]);
		expect(outcomes.every((outcome) => !outcome.ok)).toBe(true);
		for (const outcome of outcomes) expect(outcome.text).not.toBe("");
	});
});

describe("gate 相位 done 完成检查（集成：owner done → approve+提交 → 收口 + 条目核销）", () => {
	it("项目层条目随分派收口一并核销：closeNote 留痕、owner 的回报摘要不被覆盖、提交计划由程序执行", async () => {
		const cwd = tempDir("durable-close-harness-");
		const entryPath = makeGitBacklogEntry(cwd, "c.md");
		const opened = await dispatchThenApproveClose(cwd, "c.md", entryPath);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({
			status: "closed",
			reportSeq: 1,
			note: "已修复",
			gate: { kind: "done" },
		});
		// 收口处置完成清空待处置裁决（design D17）；裁决理由在投递文本与 note，提交留痕在 commit
		expect(record?.ruling).toBeUndefined();
		expect(record?.closeNote).toContain("项目层：已核销");
		expect(record?.closeNote).not.toContain("核销失败");
		// 提交计划由程序执行（design D15 ⑤）：条目文件已入临时仓提交（commit.result 留 git 输出首行）
		expect(record?.commit).toMatchObject({ files: [entryPath], message: "test: 快速修复落地" });
		expect(record?.commit?.result).toBeTruthy();
		expect(entryStatusIs(entryPath, "closed")).toBe(true);
		expect(lastCommitSubject(cwd)).toBe("test: 快速修复落地");
		// status 不再干净是预期：核销（收口步）在提交后把条目改写为 closed，条目文件不进提交计划（只列产物）
		await opened.harness.close(context);
	});

	it("条目文件不存在：提交仍执行（指向仓内其他文件）、核销失败只留痕（两层各一条），分派照常收口释放名额", async () => {
		const cwd = tempDir("durable-close-harness-missing-");
		// 仓内另建一个产物文件作为提交计划对象；条目文件不建（核销两层各失败一次，不阻断收口）
		const artifact = join(cwd, "product.txt");
		writeFileSync(artifact, "产物内容\n", "utf-8");
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "test"], { cwd });
		const opened = await dispatchThenApproveClose(cwd, "c.md", artifact);
		const record = await dispatchOf(opened, "c.md");
		expect(record).toMatchObject({ status: "closed", note: "已修复" });
		expect(record?.closeNote).toContain("项目层：核销失败");
		expect(record?.closeNote).toContain("全局层：核销失败");
		expect(lastCommitSubject(cwd)).toBe("test: 快速修复落地");
		await opened.harness.close(context);
	});
});
