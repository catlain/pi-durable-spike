// 阶段命令的输入组装（change durable-router-owner-worker 批 R2 任务 6.11，design D15 ②③）。
// 与 gate-input.ts 同构——「给 router 会话看什么」归输入组装，流程编排归 router-stage-gate.ts：
// - changeNameOf：<change> 名（命令参数的来源）——先从本次请示的 artifacts 提取，取不到回退分派记录留存的 changeName
//   （run5 缺口修复：重新请示时 artifacts 为空）；
// - stageCommandInput：请示事实前缀（gateFacts）+ durable 流程注记（STAGE_ROLE_NOTE：router 只做判断、不改 owner 的
//   方案产物——命令提示词里「主会话直接修 / 直判修订」的条款对 router 会话不适用）+ 命令展开文本（expandCommand
//   结果，与用户敲同一命令得到的展开结果逐字相同，spec「网页与程序派单的命令展开一致」）+ 裁决提交说明尾段
//   （GATE_CONTRACT——命令模板本身不含，程序侧追加，使 router 经 submit_ruling 提交裁决；批 T 起 router 的回答不再被解析）。
import type { DispatchRecord } from "./dispatch-record.ts";
import { GATE_CONTRACT } from "./gate-contract.ts";
import { gateFacts } from "./gate-input.ts";

/**
 * change 名：先从本次请示的 artifacts 提取（changeNameInArtifacts），取不到回退分派记录留存的 changeName——
 * run5 缺口修复：用户答复转交后 owner 重新请示的 artifacts 为空，此前提取不到就永久卡 awaiting_gate。
 */
export function changeNameOf(record: DispatchRecord): string | undefined {
	return changeNameInArtifacts(record.gate?.artifacts) ?? record.changeName;
}

/**
 * 从产物路径清单提取 change 名：匹配路径中的 openspec/changes/<name>/ 段（正反斜杠都认），排除 archive 归档目录；
 * 多条产物取首个命中。不回退留存值（阶段门据此判断本次是否新提取到，决定是否写入留存）。
 */
export function changeNameInArtifacts(artifacts: readonly string[] | undefined): string | undefined {
	for (const artifact of artifacts ?? []) {
		const match = artifact.match(/openspec[/\\]changes[/\\]([^/\\]+)/);
		if (match?.[1] !== undefined && match[1] !== "archive") return match[1];
	}
	return undefined;
}

/**
 * durable 流程注记（用户裁决 2026-12-31：router 只做判断，不改 owner 的方案；有问题打回 owner 修订）。
 * /opsx-review / /opsx-verify 的提示词按 pi 交互流程写成——「主会话」就是方案作者，所以有「事实性缺陷直接修 /
 * 机制类发现由主会话直判并修订」的条款；在 durable 里运行命令的是 router 会话而不是作者，这些条款对它不适用。
 * 不写明则 router 会把自己当作者：批 S run5 实证它直接改了 proposal / design / tasks、删了 spec delta 目录。
 * 同根的另外两例（run5）：verify 命令写「向用户逐项裁决：改方案 / 记录不改 / 驳回」→ router 替用户选了「记录不改」，
 * design D2 表文面漂移被带进归档；archive 命令写「须向用户确认」→ router 调 ask_user 工具问了一遍、又在裁决
 * JSON 里问一遍（同一问题两条记录，工具问出的那条答复无人消费）。所以注记不止于「别改产物」，而是把三个角色
 * （修归 owner / 判归 router / 判不了才问用户）、放行标准（按缺陷位置不按级别）与问用户的单一通道一并写明；
 * 方法本体在 ROUTER_INSTRUCTIONS「阶段门禁」段（design D12 单源），这里只做指向与点名被取代的条款。
 * 归档命令同样带本注记：归档的沉淀写入（ADR / Design Note / 注册表 / spec sync）按命令提示词执行，不受限。
 * 归档提交的完整性也写在注记里（run5：归档提交只含 change 自身 8 文件，apply 写入的记忆合并产物遗留在工作区——
 * /opsx-archive 对 backlog / 记忆改动的 --include 是「建议非强制」，durable 里没有用户接这个裁决点）。
 */
export const STAGE_ROLE_NOTE = [
	"── durable 流程注记（优先于下方命令提示词中的对应条款）──",
	"你不是这份 change 的作者：方案产物（proposal / design / tasks / specs 等 change 目录下的方案文件）由 owner 编写和修订；你只做判断，SHALL NOT 编辑、新增或删除方案产物，也 SHALL NOT 运行会改写它们的命令。",
	"下方命令提示词按 pi 交互流程写成，其中给作者和用户的处置步骤对你不适用——review 的「汇总与分流裁决」「修订与落盘」（直接修 / 主会话直判并修订 / 向用户逐项裁决）、verify 的「处置」（改方案 / 记录不改 / 驳回、阻断 / 不阻断）、archive 的「须向用户确认」：修归 owner，判归你，只有四大原则判不了或与既往决策冲突才问用户。放行与否按你 instructions「阶段门禁」段的「放行标准」——verify / archive 门：缺陷在本 change 产物里的任何应修项（含文面漂移）→ reject，这是 owner 修订的最后时机；在本 change 之外（门脚本、别的 change、工具）→ 入账、不阻断。问用户只经 submit_ruling 提交（decision: ask_user + question 字段），SHALL NOT 调用 ask_user 工具。",
	"- 裁决经 submit_ruling 工具提交（提交方式见输入尾段；被拒不等于失败，按返回的问题修正后重新提交）：decision 填 reject；reason 写审查 / 验证的结论；next 逐项列出发现的原文（出处 + 证据 + 修复建议），交 owner 修订后重新请示。修法怎么选由 owner 决定；owner 判不了会另行向你请示。",
	"- decision 填 approve：next 附不影响放行的发现的原文供 owner 参考（本 change 之外的问题按命令规则入账）。",
	"- 你可以写的只有判断凭证（命令要求的 review.md 等）。归档阶段的沉淀写入（ADR / Design Note / 注册表 / spec sync）按命令提示词执行，不在本条限制内。",
	"- 归档的提交必须完整：本 change 在 apply 阶段写入工作区的产物（以 owner 请示的产物清单与 git status 实测为准，含记忆 / 挂账 / 文档改动）SHALL 经执行门的 --include 随归档一并入库。命令里「提醒用户纳入、用户不纳入不阻塞」对你不适用——durable 里没有用户替你决定；入库不全 SHALL NOT 宣告归档完成。他方在途改动照常不夹带。",
	"── 注记结束 ──",
].join("\n");

/** 阶段命令提交文本：请示事实前缀 + durable 流程注记 + 命令展开文本 + 输出契约尾段。 */
export function stageCommandInput(
	round: number,
	file: string,
	record: DispatchRecord,
	command: string,
	what: string,
): string {
	const lines = [
		`【阶段命令 · 第 ${round} 轮】backlog 条目 ${file} 的 owner 已请示阶段完成（${record.gate?.stage ?? "未注明"}）。请按下方命令展开提示词运行${what}，审查子代理（pv-reviewer + 方法册等）经 subagent 派；命令运行完成后按输出契约在最末尾给出裁决。`,
		...gateFacts(round, file, record),
		"",
		STAGE_ROLE_NOTE,
		"",
		"── 以下为命令展开提示词（与用户敲同一命令得到的文本一致）──",
		command,
	];
	return `${lines.join("\n")}\n\n${GATE_CONTRACT}`;
}

/**
 * 一次待审 PR 的命令输入要素（change durable-pr-review-gate 任务 4.1，design D4；流程模块
 * router-pr-review-gate.ts 组装后传入——门禁结果 / diff 临时文件由程序侧先行产出，本模块纯拼装零 IO）。
 */
export type PrReviewTarget = {
	/** 仓短名（外层仓 agent / 岛仓岛目录名，同 PrRecord.repo）。 */
	readonly repo: string;
	readonly number?: number;
	readonly url: string;
	/** head 分支（workbench/* 前缀）。 */
	readonly branch: string;
	/** PR 变更文件（仓根相对路径，gh pr view --json files 原样）。 */
	readonly files: readonly string[];
	/** 门禁结果摘要（程序侧实跑：绿 = 通过摘要；红不进本清单——门禁红另有拒绝处置，不提交审查命令）。 */
	readonly gate: string;
	/** 该 PR 的 diff 临时文件绝对路径（程序 gh pr diff 落盘；pv-reviewer 读文件，不内联 diff）。 */
	readonly diffPath: string;
};

/**
 * /pr-review §2 六条审查清单正文（2027-01-01 版本逐字搬运，只读上位产物不改动；「只审语义，
 * 不审格式」——守卫 ①②③ 已过格式门，格式类发现不在裁决范围）。
 */
const PR_REVIEW_CHECKLIST = [
	"── 审查清单（只审语义，不审格式——守卫 ①②③ 已过格式门）──",
	"1. 边界：diff 改动的文件是否都在条目 what / boundary 划定的范围内；越界 = Critical",
	"2. 一致性：代码 ↔ 测试 ↔ 文档（Design Note / README / spec）三者互证——文档里写的数字 / 路径 / 行为在 diff 里能找到对应；失实 = Critical",
	"3. 测试：新增或修改的运行时代码有对应用例；用例断言行为不断言实现细节；缺 = Warning",
	"4. change 件（route=change）：design 决策带 Type / Sediment-to；tasks 全勾；verify.md 有门禁段结论",
	"5. 归档 PR（标题含「归档」）：只审 ① 足迹行 + Last validated 是否刷新 ② 主 spec 的 delta sync 与 change specs/ 一致 ③ .openspec.yaml 跟着搬到 archive；搬运本身不审",
	"6. 不审：格式 / 行数 / CRLF / 命名风格 / 提交信息",
	"── 清单结束 ──",
].join("\n");

/**
 * PR 审查命令提交文本（任务 4.1，design D4）：四段同构 archiveCommandInput——
 * ① 审查语境前缀（待审 PR 清单 url / number / branch / files + 门禁结果 + 程序合并边界声明 + findings
 *    落盘路径指令）＋ ② STAGE_ROLE_NOTE（复用整段，不裁剪：条款主旨「判归 router / 修归 owner /
 *    submit_ruling 单一通道」审查语境全部适用；归档专属两条（沉淀写入不受限 / 提交必须完整）在审查
 *    命令是惰性条款——router 在审查语境本就无沉淀写入面与提交面，不会触发错误行为，原样复用零风险；
 *    语境消歧由前缀「本次是 PR 审查命令」承担）＋ ③ /pr-review §2 六条审查清单正文 + diff 路径（已在
 *    清单段逐 PR 给出）＋ ④ GATE_CONTRACT 尾段（契约已含审查裁决口径：approve 不要求 next / commit、
 *    reason ≤ 500 字全文落报告）。
 * findings 通道（design D3 推导）：reject comment 要用 Critical 全文、报告要承载全文——reason 只载
 * ≤ 500 字摘要，程序侧拿全文的唯一通道是文件：命令要求 router 派 pv-reviewer 后把 findings 全文
 * （JSON）写入 findingsPath 再 submit_ruling；程序侧结算时读该文件（读不到退化仅 reason 并留痕）。
 */
export function prReviewCommandInput(
	round: number,
	file: string,
	change: string | undefined,
	entryText: string,
	targets: readonly PrReviewTarget[],
	findingsPath: string,
): string {
	const prLines = targets.flatMap((target) => {
		const head = `- PR：${target.repo}#${target.number ?? "?"} ${target.url}（分支 ${target.branch}，门禁绿）`;
		const files = target.files.length > 0 ? `  变更文件：${target.files.join("、")}` : "  变更文件：（无）";
		const gate = `  门禁结果（程序实跑通过）：${target.gate.split("\n").slice(-1)[0]?.slice(0, 200) || "通过"}`;
		const diff = `  diff 文件（已落盘，读它审，勿自行跑 gh）：${target.diffPath}`;
		return [head, files, gate, diff];
	});
	const lines = [
		`【PR 审查 · 第 ${round} 轮】backlog 条目 ${file} 的 PR 已过程序侧门禁，请你审查语义并裁决。本次是 PR 审查命令（非阶段命令、非归档命令）：只审下方清单内的问题，裁决经 submit_ruling 提交；合并、关闭、Warning 留痕与报告落盘由程序在你裁决后执行，你不运行 git / gh。`,
		`- 条目：${file}${change !== undefined ? `（change：${change}）` : ""}`,
		`- 条目全文（边界判定依据${entryText === "" ? "；本次未取到，按 diff 自身语义审，边界项不判 Critical" : ""}）：`,
		...(entryText === "" ? [] : entryText.split("\n").map((line) => `  ${line}`)),
		...prLines,
		`- findings 落盘：派 pv-reviewer 审完后，把其输出末尾 JSON 块全文（{verdict, findings: [{severity, file, line, issue, evidence}]}，零发现是合法 verdict）原样写入文件 ${findingsPath}（用写文件工具），再 submit_ruling——reason 写 ≤ 500 字要点摘要，Critical / Warning 全文以 findings 文件承载（程序读它写审查报告与 PR 评论；不写文件程序只能拿到 reason 摘要）。`,
		"- 合并边界（程序侧硬判定，你的裁决不得越过）：程序只合 head 分支带 workbench/ 前缀的 PR；approve（无 Critical）且门禁绿两条件同时满足才合；涉保护路径的 PR 已被程序标记留人、不在本次清单；你只给 approve / reject，不执行合并。",
		"",
		STAGE_ROLE_NOTE,
		"",
		"── 以下为审查清单正文（/pr-review §2）──",
		PR_REVIEW_CHECKLIST,
	];
	return `${lines.join("\n")}\n\n${GATE_CONTRACT}`;
}

/**
 * 合并后归档命令提交文本（批 F §5.2，design D9）：归档由对账在「工作 PR 全 merged」后触发（非 owner
 * 请示）——前缀不是请示事实，而是归档语境说明（工作 PR 已全部合并、当前工作目录即归档检出根）；
 * 注记与输出契约尾段与阶段命令同款（STAGE_ROLE_NOTE：router 只做判断，归档沉淀写入按命令提示词执行；
 * GATE_CONTRACT：裁决经 submit_ruling 提交——归档 approve 不附 commit，见契约口径段）。
 */
export function archiveCommandInput(round: number, file: string, change: string, command: string): string {
	const lines = [
		`【合并后归档 · 第 ${round} 轮】backlog 条目 ${file} 的工作 PR 已全部合并。请按下方命令展开提示词，对 change「${change}」运行归档（含 delta→主 spec sync、change 移入 archive、挂账核销与执行门提交；沉淀写入按命令提示词执行，当前工作目录即本分派的归档检出根）；命令运行完成后按输出契约在最末尾给出裁决。`,
		`- 条目：${file}`,
		`- change：${change}`,
		`- 归档语境：本次命令由程序在合并后触发；你只做归档判断与命令要求的写入，SHALL NOT 运行 git push / gh pr merge（归档分支的推送与提 PR 由程序在你 approve 后执行）。`,
		"",
		STAGE_ROLE_NOTE,
		"",
		"── 以下为命令展开提示词（与用户敲同一命令得到的文本一致）──",
		command,
	];
	return `${lines.join("\n")}\n\n${GATE_CONTRACT}`;
}
