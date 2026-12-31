// run5 缺口修复的断言面（change durable-router-owner-worker tasks 6.14–6.16 + 挂账 20261231-121143-51）。
// 取证见 apply-log「批 S 收尾」：归档提交不含实施产物 / 入账落错层 / shepherd 拦截 18 次 / owner 峰值 30 万 token /
// 重新请示 artifacts 为空时死锁。阶段门的行为断言在 router-stage-gate.test.ts，这里只测常量层与纯函数。
import { existsSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { DispatchRecord } from "../durable-ext/dispatch-record.ts";
import { OWNER_INSTRUCTIONS } from "../durable-ext/owner-instructions.ts";
import { CLUSTER_ROOT } from "../durable-ext/paths.ts";
import { ROUTER_INSTRUCTIONS } from "../durable-ext/router-instructions.ts";
import { changeNameInArtifacts, changeNameOf, STAGE_ROLE_NOTE } from "../durable-ext/stage-command-input.ts";

const record: DispatchRecord = {
	ownerConversationId: 211 as ConversationId,
	anchorTaskId: 212 as TaskId,
	round: 1,
	status: "awaiting_gate",
	route: "change",
	reportSeq: 2,
	gate: { kind: "stage_done", stage: "apply", summary: "补修完成", artifacts: [] },
};

describe("tasks 6.14 · 归档提交完整性（run5：归档提交只含 change 自身 8 文件）", () => {
	it("阶段命令注记与 router 指令都写明：apply 产物经 --include 随归档入库，「用户不纳入不阻塞」不适用，入库不全不宣告完成", () => {
		for (const text of [STAGE_ROLE_NOTE, ROUTER_INSTRUCTIONS]) {
			expect(text).toContain("--include");
			expect(text).toContain("用户不纳入不阻塞");
			expect(text).toContain("SHALL NOT 宣告归档完成");
			expect(text).toContain("他方在途改动照常不夹带");
		}
	});
});

describe("tasks 6.14 · 工具规矩（run5：shepherd 拦截 18 次——bash grep -r 10、内联脚本 8）", () => {
	it("router 与 owner 指令都写明：搜索用 grep 工具或 code-graph、不在 bash 里 grep -r；脚本先落文件再运行", () => {
		for (const text of [ROUTER_INSTRUCTIONS, OWNER_INSTRUCTIONS]) {
			expect(text).toContain("不在 bash 里 grep -r");
			expect(text).toContain("脚本先落文件再运行");
			expect(text).toContain("不用内联脚本 / heredoc");
		}
	});
});

describe("tasks 6.16 · owner 上下文从源头减量（run5：owner 峰值 30 万 token；durable 压缩阈值贴模型窗口，配置不是杠杆）", () => {
	it("owner 指令要求派子代理时限定回报篇幅、以产物为据；重新请示同样带 artifacts", () => {
		expect(OWNER_INSTRUCTIONS).toContain("限定回报篇幅");
		expect(OWNER_INSTRUCTIONS).toContain("以产物文件为准");
		expect(OWNER_INSTRUCTIONS).toContain("重新请示（打回补正、用户答复到达后）同样带上");
	});
});

describe("死锁缺口修复（挂账 20261231-121143-51）：change 名提取的回退", () => {
	it("本次产物里有 change 目录路径 → 取它；没有 → 回退分派留存的 changeName；留存也没有 → undefined", () => {
		expect(changeNameOf({ ...record, changeName: "y" })).toBe("y");
		expect(changeNameOf(record)).toBeUndefined();
		const withPath = { ...record, changeName: "y", gate: { ...record.gate!, artifacts: ["/w/openspec/changes/z/a.md"] } };
		expect(changeNameOf(withPath)).toBe("z");
		// 提取函数不回退留存值（阶段门据此判断本次是否新提取到，决定是否写留存）；归档目录不算 change 名
		expect(changeNameInArtifacts([])).toBeUndefined();
		expect(changeNameInArtifacts(undefined)).toBeUndefined();
		expect(changeNameInArtifacts(["/w/openspec/changes/archive/2026-12-31-z/a.md"])).toBeUndefined();
		expect(changeNameInArtifacts(["C:\\w\\openspec\\changes\\win-path\\design.md"])).toBe("win-path");
	});
});

describe("tasks 6.15 · 会话工作目录 = 簇根（run5：router 入账落进 spike 目录自己的 .pi/backlog/）", () => {
	it("CLUSTER_ROOT 指向群岛簇主场（含 openspec/changes 与 AGENTS.md），不是 spike 目录", () => {
		expect(basename(CLUSTER_ROOT)).toBe("catlain");
		expect(CLUSTER_ROOT.endsWith(`${sep}pi-durable-spike`)).toBe(false);
		expect(existsSync(join(CLUSTER_ROOT, "openspec", "changes"))).toBe(true);
		expect(existsSync(join(CLUSTER_ROOT, "AGENTS.md"))).toBe(true);
	});
});
