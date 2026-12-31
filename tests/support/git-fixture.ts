// 临时 git 仓夹具（change durable-router-owner-worker 批 R1：done 门集成测试——提交计划由程序执行
// `git add + git commit`，产物文件须在真实 git 仓内才能走通仓定位 → 分组 → 提交全链路）。
// 隔离纪律：临时目录内 git init（无钩子——提交守卫在外层仓 .git/hooks，不影响测试仓），
// user.email / user.name 显式配置（CI 环境无全局 git 身份时 commit 会失败）。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 在临时 cwd 建 .pi/backlog/<file> 条目文件并把 cwd 初始化为 git 仓。
 * 返回条目绝对路径（提交计划 files 与核销断言共用）。
 */
export function makeGitBacklogEntry(cwd: string, fileName: string, title = "集成夹具条目"): string {
	const entryDir = join(cwd, ".pi", "backlog");
	mkdirSync(entryDir, { recursive: true });
	const entryPath = join(entryDir, fileName);
	writeFileSync(
		entryPath,
		`# ${title}\n- 状态: open\n- 到哪了: tests/support/git-fixture.ts 夹具，不承载真实待办\n- 涉及: tests/support/git-fixture.ts\n`,
		"utf-8",
	);
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "test"], { cwd });
	return entryPath;
}

/** git log -1 --format=%s 的首行（提交执行断言用；无提交 / 空仓返回空串，不抛错）。 */
export function lastCommitSubject(cwd: string): string {
	try {
		return execFileSync("git", ["log", "-1", "--format=%s"], { cwd, encoding: "utf-8" }).trim();
	} catch {
		return "";
	}
}

/** git status --porcelain 是否干净（提交后无残留未提交改动断言用）。 */
export function gitStatusClean(cwd: string): boolean {
	return execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf-8" }).trim() === "";
}
