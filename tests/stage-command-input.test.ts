// 阶段命令输入的组成（change durable-router-owner-worker；批 S run5 回归）。
// 背景（用户裁决 2026-12-31）：router 只做判断、不改 owner 的方案产物。/opsx-review 提示词按 pi 交互流程写成
// （「主会话」= 方案作者，有「直接修 / 直判修订」条款），durable 里运行命令的是 router 会话——run5 实证它把自己
// 当作者直接改了 proposal / design / tasks。修复：命令展开文本之前加 durable 流程注记（STAGE_ROLE_NOTE）。
import { describe, expect, it } from "vitest";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { DispatchRecord } from "../durable-ext/dispatch-record.ts";
import { GATE_CONTRACT } from "../durable-ext/gate-contract.ts";
import { changeNameOf, stageCommandInput } from "../durable-ext/stage-command-input.ts";

const record: DispatchRecord = {
	ownerConversationId: 211 as ConversationId,
	anchorTaskId: 212 as TaskId,
	round: 1,
	status: "awaiting_gate",
	route: "change",
	reportSeq: 1,
	gateAttemptedSeq: 1,
	gate: {
		kind: "stage_done",
		stage: "propose",
		summary: "propose 阶段完成",
		artifacts: ["C:/w/openspec/changes/foo-merge/tasks.md"],
	},
};
const command = "【命令展开文本】\n4. 汇总与分流裁决：事实性缺陷（直接修）……主会话直判并进步骤 5 修订。";

describe("stageCommandInput · durable 流程注记（用户裁决：router 只做判断）", () => {
	const text = stageCommandInput(4, "20261230-222926-12.md", record, command, "审查（review）");

	it("注记位于请示事实之后、命令展开文本之前；命令文本逐字保留；输出契约尾段在最后", () => {
		const facts = text.indexOf("- 条目：20261230-222926-12.md（第 1 轮派单）");
		const note = text.indexOf("── durable 流程注记");
		const noteEnd = text.indexOf("── 注记结束 ──");
		const commandHead = text.indexOf("── 以下为命令展开提示词");
		const commandBody = text.indexOf(command);
		const contract = text.indexOf(GATE_CONTRACT);
		expect(facts).toBeGreaterThan(-1);
		expect(note).toBeGreaterThan(facts);
		expect(noteEnd).toBeGreaterThan(note);
		expect(commandHead).toBeGreaterThan(noteEnd);
		expect(commandBody).toBeGreaterThan(commandHead);
		expect(contract).toBeGreaterThan(commandBody);
		expect(contract).toBe(text.length - GATE_CONTRACT.length);
	});

	it("注记写明：router 不是作者、不改方案产物；命令里给作者 / 用户的处置步骤不适用；三个角色与放行标准指向 instructions；verify / archive 门按缺陷位置判；问用户只经输出契约；只写判断凭证、归档沉淀写入不受限", () => {
		expect(text).toContain("你不是这份 change 的作者");
		expect(text).toContain("SHALL NOT 编辑、新增或删除方案产物");
		expect(text).toContain("「汇总与分流裁决」「修订与落盘」");
		expect(text).toContain("改方案 / 记录不改 / 驳回");
		expect(text).toContain("「须向用户确认」");
		expect(text).toContain("修归 owner，判归你");
		expect(text).toContain("判不了或与既往决策冲突才问用户");
		expect(text).toContain("「放行标准」");
		expect(text).toContain("含文面漂移");
		expect(text).toContain("这是 owner 修订的最后时机");
		expect(text).toContain("入账、不阻断");
		expect(text).toContain("SHALL NOT 调用 ask_user 工具");
		expect(text).toContain("decision 填 reject");
		expect(text).toContain("逐项列出发现的原文");
		expect(text).toContain("交 owner 修订后重新请示");
		expect(text).toContain("decision 填 approve");
		expect(text).toContain("你可以写的只有判断凭证");
		expect(text).toContain("归档阶段的沉淀写入");
	});

	it("verify / archive 命令同样带注记（同一组装函数）", () => {
		const verify = stageCommandInput(5, "20261230-222926-12.md", { ...record, gate: { ...record.gate!, stage: "apply" } }, "/opsx-verify foo-merge 展开", "验证（verify）");
		const archive = stageCommandInput(5, "20261230-222926-12.md", record, "/opsx-archive foo-merge 展开", "归档（archive）");
		expect(verify).toContain("── durable 流程注记");
		expect(archive).toContain("── durable 流程注记");
	});

	it("changeNameOf：从产物路径取 change 名，排除 archive 目录", () => {
		expect(changeNameOf(record)).toBe("foo-merge");
		expect(changeNameOf({ ...record, gate: { kind: "stage_done", stage: "propose", artifacts: ["C:/w/openspec/changes/archive/2026-12-31-x/tasks.md"] } })).toBeUndefined();
	});
});
