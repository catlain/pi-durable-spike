// scan-changes 测试（change durable-router-owner-worker 任务 3.8；design D12：扫描输入的活跃
// change 清单逐项附最近改动时间 / 空目录标注，spec 场景「活跃 change 清单附最近改动时间」）。
// 断言面：
// - listActiveChangesWithActivity：lastModifiedMs = 目录顶层文件（仅 isFile，子目录不参与）mtime
//   最大值；空目录 undefined；目录名升序；archive/ 不计入（迁移自 listActiveChanges 的语义回归）。
// - assembleScanInput 渲染：「当前时刻：YYYY-MM-DD HH:MM（本地）」行 + change 行两种形态
//   （最近改动 + 相对时长 / 空目录）。now 注入固定值，本地时间构造与 formatLocalTime 自洽（不跨时区）。
// 相对时长取整口径：<60 分钟按分钟、<24 小时按小时、否则按天（向下取整，formatRelativeAge 注释）。
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { formatLocalTime, listActiveChangesWithActivity } from "../durable-ext/scan-changes";
import { assembleScanInput } from "../durable-ext/scan-input";

/** 临时 changesDir 夹具：alpha-empty（空目录）+ delta-files（proposal.md 10:00 / tasks.md 11:30
 * + specs/ 子目录——子目录不参与 mtime 采集）+ archive/（不计入活跃清单的语义回归）。 */
function makeChangesFixture(): { root: string; tasksMtime: Date; now: number } {
	const root = mkdtempSync(join(tmpdir(), "scan-changes-"));
	const withFiles = join(root, "delta-files");
	mkdirSync(join(withFiles, "specs"), { recursive: true });
	writeFileSync(join(withFiles, "proposal.md"), "# proposal\n", "utf-8");
	writeFileSync(join(withFiles, "tasks.md"), "# tasks\n", "utf-8");
	writeFileSync(join(withFiles, "specs", "spec.md"), "# spec\n", "utf-8");
	mkdirSync(join(root, "alpha-empty"));
	mkdirSync(join(root, "archive"));
	mkdirSync(join(root, "archive", "old-one"));
	const proposalMtime = new Date("2026-12-30T10:00:00");
	const tasksMtime = new Date("2026-12-30T11:30:00");
	utimesSync(join(withFiles, "proposal.md"), proposalMtime, proposalMtime);
	utimesSync(join(withFiles, "tasks.md"), tasksMtime, tasksMtime);
	const now = new Date("2026-12-30T12:00:00").getTime();
	return { root, tasksMtime, now };
}

/** 临时目录清理（杀软延迟删除判例：maxRetries 重试，仍失败告警不抛、残留名留痕）。 */
function removeTempDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	} catch (err) {
		console.warn(`[scan-changes] 临时目录清理失败（残留留痕）: ${dir}`, err);
	}
}

describe("scan-changes 活跃 change 清单附最近改动时间（任务 3.8，design D12）", () => {
	const fixture = makeChangesFixture();
	afterAll(() => removeTempDir(fixture.root));

	it("listActiveChangesWithActivity：顶层文件 mtime 最大值、空目录 undefined、升序、archive 不计入", () => {
		const result = listActiveChangesWithActivity(fixture.root, fixture.now);
		// 目录名升序；archive/ 与其下条目不计入（迁移自 listActiveChanges 的既有口径）
		expect(result.map((change) => change.name)).toEqual(["alpha-empty", "delta-files"]);
		// 空目录如实返回 undefined（spec「空目录 SHALL 如实标注」的事实采集面）
		expect(result[0]).toEqual({ name: "alpha-empty", lastModifiedMs: undefined });
		// 顶层文件 mtime 最大值 = tasks.md（11:30 > proposal.md 10:00）；specs/ 子目录不参与
		expect(result[1].lastModifiedMs).toBe(fixture.tasksMtime.getTime());
	});

	it("assembleScanInput 渲染：当前时刻行 + change 行（最近改动 + 相对时长 / 空目录）", () => {
		// cwd 用不含项目层 backlog 的临时目录（全局层真实条目不参与断言）
		const cwd = mkdtempSync(join(tmpdir(), "scan-changes-cwd-"));
		try {
			const text = assembleScanInput({ cwd, changesDir: fixture.root, now: fixture.now });
			expect(text).toContain(`当前时刻：${formatLocalTime(fixture.now)}（本地）`);
			// 30 分钟差 → 分钟口径；本地时间构造与 formatLocalTime 同区自洽
			expect(text).toContain(`- delta-files（最近改动 ${formatLocalTime(fixture.tasksMtime.getTime())}，30 分钟前）`);
			expect(text).toContain("- alpha-empty（空目录）");
			expect(text).not.toContain("old-one");
		} finally {
			removeTempDir(cwd);
		}
	});
});
