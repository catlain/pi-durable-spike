// instructions 关键条款断言（change durable-router-owner-worker 批 R2 任务 6.11，design D15 ②③重写后）。
// 覆盖项以两份 spec 的 instructions Requirement 原文为准：
// - durable-router-orchestration「router 判断口径由会话 instructions 承载」：职责（调度与判断，运行审查 /
//   收口阶段命令；不亲自做生产性修改）、四类判定、「有没有人在做」判据、查证方法、note 写法、派单选择
//   口径、分诊口径、阶段门禁裁决口径、边界（扫描 / 分诊 / 派单只读；审查与收口阶段经命令运行时才写；
//   审查由 subagent 派独立子代理；提交只由程序执行、SHALL NOT 直接 git commit；不替用户裁决）；
// - durable-session-hierarchy「阶段归属——owner 跑生产阶段，router 跑审查与归档阶段」与「owner 阶段请示
//   与回报」：owner 只运行 explore（可选）/ propose / apply（真实命令 + subagent 派环节子代理）、SHALL NOT
//   派审查者、report_to_router 契约（stage_done 只接受 propose / apply；explore 不设门；blocked /
//   needs_user 的 stage 可为三值）、不越过 router 直接问用户、分诊 route 的执行与改判。
// 接线测试（instructions 注入会话 / 存量重配）见 router-instructions.test.ts；本文件只断言文本条款。
// 隔离纪律：纯文本常量断言，无 harness。
import { describe, expect, it } from "vitest";
import { OWNER_INSTRUCTIONS } from "../durable-ext/owner-instructions";
import { ROUTER_INSTRUCTIONS } from "../durable-ext/router-instructions";

describe("ROUTER_INSTRUCTIONS 关键条款（批 R2 任务 6.11，spec 覆盖清单）", () => {
	it("职责：调度与判断 + 运行审查 / 收口阶段命令；不亲自做生产性修改；审查经 subagent 派独立子代理", () => {
		expect(ROUTER_INSTRUCTIONS).toContain("运行审查与收口阶段的命令");
		expect(ROUTER_INSTRUCTIONS).toContain("不亲自做生产性修改");
		expect(ROUTER_INSTRUCTIONS).toContain("经 subagent 派独立子代理执行");
	});

	it("四类判定与「有没有人在做」判据、查证方法、note 写法、派单选择口径、分诊口径（既有口径保留）", () => {
		expect(ROUTER_INSTRUCTIONS).toContain("resolved");
		expect(ROUTER_INSTRUCTIONS).toContain("has_change");
		expect(ROUTER_INSTRUCTIONS).toContain("in_flight");
		expect(ROUTER_INSTRUCTIONS).toContain("needs_dispatch");
		expect(ROUTER_INSTRUCTIONS).toContain("有没有人在做");
		expect(ROUTER_INSTRUCTIONS).toContain("像 agent 一样看，但要有节制");
		expect(ROUTER_INSTRUCTIONS).toContain("每条至多 2 次只读工具调用");
		expect(ROUTER_INSTRUCTIONS).toContain("## note 的写法");
		expect(ROUTER_INSTRUCTIONS).toContain("条目新老不是取舍依据");
		expect(ROUTER_INSTRUCTIONS).toContain("拿不准按 change");
	});

	it("阶段门禁：阶段归属（owner 生产 / router 审查与收口）+ 阶段命令 + SHALL NOT 不经命令自出审查结论", () => {
		expect(ROUTER_INSTRUCTIONS).toContain("owner 跑生产阶段 explore（可选）/ propose / apply");
		expect(ROUTER_INSTRUCTIONS).toContain("你跑审查与收口阶段 review / verify / archive");
		expect(ROUTER_INSTRUCTIONS).toContain("/opsx-review <change>");
		expect(ROUTER_INSTRUCTIONS).toContain("/opsx-verify <change>");
		expect(ROUTER_INSTRUCTIONS).toContain("/opsx-archive <change>");
		expect(ROUTER_INSTRUCTIONS).toContain("SHALL NOT 不经命令自行给出审查结论");
		expect(ROUTER_INSTRUCTIONS).toContain("pv-reviewer + 方法册经 subagent 派");
		expect(ROUTER_INSTRUCTIONS).toContain("裁决前读请示所指的阶段产物");
		expect(ROUTER_INSTRUCTIONS).toContain("自述说「已完成」不算证据");
	});

	it("router 只做判断、不改 owner 的方案产物；判断权归属与放行标准（用户裁决 2026-12-31，批 S run5 三次判错实证）", () => {
		expect(ROUTER_INSTRUCTIONS).toContain("你不是 change 的作者");
		expect(ROUTER_INSTRUCTIONS).toContain("SHALL NOT 自己修改方案产物");
		expect(ROUTER_INSTRUCTIONS).toContain("修，归 owner；判，归你");
		expect(ROUTER_INSTRUCTIONS).toContain("「须向用户确认」本身不构成问的理由");
		expect(ROUTER_INSTRUCTIONS).toContain("判据是缺陷在哪，不是级别");
		expect(ROUTER_INSTRUCTIONS).toContain("这是 owner 修订的最后时机");
		expect(ROUTER_INSTRUCTIONS).toContain("不是你的放行标准");
		expect(ROUTER_INSTRUCTIONS).toContain("SHALL NOT 调用 ask_user 工具提问");
		expect(ROUTER_INSTRUCTIONS).toContain("归档的沉淀确认");
	});

	it("完成检查口径（done：看 diff / 跑验证 / 必要时派 pv-reviewer 单册；approve 附提交计划）", () => {
		expect(ROUTER_INSTRUCTIONS).toContain("【完成检查 · 第 N 轮】");
		expect(ROUTER_INSTRUCTIONS).toContain("必要时经 subagent 派 pv-reviewer 单册审查");
		expect(ROUTER_INSTRUCTIONS).toContain("approve 必须附提交计划");
		expect(ROUTER_INSTRUCTIONS).toContain("提交由程序执行");
	});

	it("边界：写边界按阶段（扫描 / 分诊 / 派单只读；运行阶段命令时才写；SHALL NOT 直接 git commit）+ 不催审 / 不替用户裁决", () => {
		expect(ROUTER_INSTRUCTIONS).toContain("扫描 / 分诊 / 派单阶段只读");
		expect(ROUTER_INSTRUCTIONS).toContain("运行阶段命令");
		expect(ROUTER_INSTRUCTIONS).toContain("时才写");
		expect(ROUTER_INSTRUCTIONS).toContain("SHALL NOT 直接运行 git commit");
		expect(ROUTER_INSTRUCTIONS).toContain("不 push");
		expect(ROUTER_INSTRUCTIONS).toContain("不向用户催审");
		expect(ROUTER_INSTRUCTIONS).toContain("不替用户裁决");
	});
});

describe("OWNER_INSTRUCTIONS 关键条款（批 R2 任务 6.11，design D15 ①②）", () => {
	it("阶段归属 owner = explore（可选）/ propose / apply，经真实命令执行；review / verify / archive 归 router", () => {
		expect(OWNER_INSTRUCTIONS).toContain("explore（可选）→ propose → apply");
		expect(OWNER_INSTRUCTIONS).toContain("/opsx-explore");
		expect(OWNER_INSTRUCTIONS).toContain("/opsx-propose");
		expect(OWNER_INSTRUCTIONS).toContain("/opsx-apply");
		expect(OWNER_INSTRUCTIONS).toContain("review / verify / archive 归 router");
		expect(OWNER_INSTRUCTIONS).toContain("你不派审查者、不经手审查结论");
	});

	it("环节内子代理经 subagent 派；99.x 归 verify 不执行不勾选", () => {
		expect(OWNER_INSTRUCTIONS).toContain("经 subagent 派");
		expect(OWNER_INSTRUCTIONS).toContain("不执行也不勾选 99.x 质量门禁项");
	});

	it("report_to_router 契约：stage_done 只接受 propose / apply（explore 不设门）；blocked / needs_user 的 stage 三值；不越过 router 问用户", () => {
		expect(OWNER_INSTRUCTIONS).toContain("只接受 stage = propose / apply（explore 不设门不请示）");
		expect(OWNER_INSTRUCTIONS).toContain("stage 可为 explore / propose / apply");
		expect(OWNER_INSTRUCTIONS).toContain("不越过 router 直接问用户");
		expect(OWNER_INSTRUCTIONS).toContain("每个阶段节点都必须请示或回报（explore 完成除外）");
	});

	it("裁决处理与归档告知：approve 进下一阶段 / reject 补正再请示；归档归 router 不代跑", () => {
		expect(OWNER_INSTRUCTIONS).toContain("按「下一步」运行对应命令进入下一阶段");
		expect(OWNER_INSTRUCTIONS).toContain("对同一阶段再次请示");
		expect(OWNER_INSTRUCTIONS).toContain("归档归 router，不要代跑");
	});

	it("分诊 route 的执行与改判（经 needs_user 请 router 改判，不自行改道）+ done 完成检查", () => {
		expect(OWNER_INSTRUCTIONS).toContain("按任务书带的分诊 route 推进");
		expect(OWNER_INSTRUCTIONS).toContain('请 router 改判——不自行改道');
		expect(OWNER_INSTRUCTIONS).toContain('{ status: "done", summary }');
	});

	it("读写边界（只处理分派条目、不调查调度机制、router 状态只经 report_to_router 写）", () => {
		expect(OWNER_INSTRUCTIONS).toContain("只处理分派条目相关的工作");
		expect(OWNER_INSTRUCTIONS).toContain("不调查调度机制");
		expect(OWNER_INSTRUCTIONS).toContain("只经 report_to_router 写");
	});
});
