// 裁决提交夹具（change durable-router-owner-worker 测试支撑；批 R1 从 router-harness.ts 拆出——
// shepherd 200 行阈值；批 T 任务 6.20 重写，design D17：裁决不再喂「回答末尾 JSON 文本」，改为喂
// submit_ruling 工具调用参数（makeRoute / routerRoute 收到对象即回 fauxToolCall("submit_ruling", …)，
// 工具内按 validateRuling 校验合格写 doc.ruling，gate / done / stage 相位读 doc）。
// 断言面对齐 gate-contract.ts validateRuling 与 GATE_CONTRACT 口径（design D6 / D15 / D17）。
import type { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fileURLToPath } from "node:url";
import type { Ruling } from "../../durable-ext/gate-contract";
import { RouterDoc } from "../../durable-ext/router-doc";

/** 存在的绝对路径（validateRuling 校验 commit.files 存在性；指向本夹具文件自身，零外部依赖）。 */
const EXISTING_PATH = fileURLToPath(new URL("./ruling-fixtures.ts", import.meta.url));

/** submit_ruling 的工具入参形态（file 缺省 c.md = 测试标准条目；seq 按请示序号给，工具按它锚定分派）。 */
export type RulingToolArgs = {
	file: string;
	seq: number;
	decision: string;
	reason: string;
	next?: string;
	question?: string;
	commit?: { files: string[]; message: string };
};

/** 阶段裁决放行（approve 非 done：next 必填——validateRuling 口径）；file 缺省 c.md = 测试标准条目，多条目场景按条目传。 */
export const rulingApprove = (seq = 1, file = "c.md"): RulingToolArgs => ({
	file,
	seq,
	decision: "approve",
	reason: "四件套齐全，可以进入下一阶段。",
	next: "进入 apply：派 pv-executor 按 tasks.md 节执行。",
});

/** 阶段裁决打回（reject：next 可选）；file 同 rulingApprove。 */
export const rulingReject = (seq = 1, file = "c.md"): RulingToolArgs => ({
	file,
	seq,
	decision: "reject",
	reason: "tasks.md 缺测试任务，先补齐再请示。",
});

/** 裁决问用户（ask_user：question 必填）。 */
export const rulingAskUser = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "ask_user",
	reason: "与 ADR-0082 的表述冲突，四大原则判不了。",
	question: "条目 c.md：review 环节由谁发起？候选 A：router 放行后由 owner 派 worker；候选 B：等用户手工发起。",
});

/** 问用户但缺 question（工具校验拒绝的路径：裁决不落 doc、相位留痕）。 */
export const rulingAskUserNoQuestion = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "ask_user",
	reason: "取舍涉及既有决策，判不了。",
});

/** router 未提交合格裁决的应答（纯文本收尾、不调 submit_ruling：run 结算后 doc 无本轮 ruling）。 */
export const RULING_MALFORMED = "裁决完成，可以继续。";

/**
 * verify 命令的裁决应答（stage_done(apply)；任务 3.3：verify 通过的 approve 必附提交计划（与 done 同标准）。
 * 不带 next：程序侧投 owner 的告知用缺省文案（批 D §3.5：PR 已提、等待用户合并）——测试断言该路径。
 */
export const VERIFY_APPROVE = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "approve",
	reason: "验证全绿，产物完整。",
	commit: { files: [EXISTING_PATH], message: "opsx(apply): change y 产物落地" },
});
export const VERIFY_REJECT = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "reject",
	reason: "测试未跑通，先补验证。",
});

/**
 * 合并后归档的裁决应答（批 F §5 重加，design D9；批 D 删版的 ARCHIVE_APPROVE / ARCHIVE_REJECT 按新链路
 * 重加）：分派 awaiting_merge 上的归档裁决——approve 不附 commit（归档提交由 /opsx-archive 命令自身在归档
 * 检出完成，validateRuling 归档分支走 next 必填）；reject 写清归档缺什么。
 */
export const ARCHIVE_APPROVE = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "approve",
	reason: "归档完成：delta 已 sync、change 已移入 archive、挂账已核销。",
	next: "归档产物已提交在归档分支，等待程序 push 与提 PR。",
});
export const ARCHIVE_REJECT = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "reject",
	reason: "spec sync 未做全，change 目录残留 delta。",
});

/** 合并后归档的 ask_user 裁决（批 F 返修，design D9 补段：同 reject 打回重置，reason 带 question）。 */
export const ARCHIVE_ASK_USER = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "ask_user",
	reason: "归档足迹的取舍与 ADR 约定冲突，判不了。",
	question: "挂账核销未完成，是先补核销再归档，还是先归档、核销挂账留待后续？",
});

/** PR 审查的裁决应答（批 D2 任务 4.3；design D3 审查语境——approve 不要求 next / commit，validateRuling 审查分支放行）。 */
export const REVIEW_APPROVE = (seq = 1, file = "c.md"): RulingToolArgs => ({
	file,
	seq,
	decision: "approve",
	reason: "无 Critical，Warning 一条已在 findings 全文，可合并。",
});

/** PR 审查的 reject 应答（reason 按摘要写，Critical 全文由 findings 文件承载——design D3）。 */
export const REVIEW_REJECT = (seq = 1, file = "c.md"): RulingToolArgs => ({
	file,
	seq,
	decision: "reject",
	reason: "含 Critical：越界改动，先补正再请示。",
});

/**
 * done 完成检查的 approve（批 R1 任务 6.10，design D15 ④⑤；6.20 起为 submit_ruling 参数）：
 * commit.files 传产物绝对路径（validateRuling 校验存在性，测试指向临时 git 仓内文件）。
 */
export const doneApproveWithCommit = (files: readonly string[], message = "test: 快速修复落地", seq = 1, file = "c.md"): RulingToolArgs => ({
	file,
	seq,
	decision: "approve",
	reason: "产物核对通过，改动完整可验证。",
	commit: { files: [...files], message },
});

/** done 完成检查的 approve 但缺提交计划（validateRuling 拒绝：doc 不写 ruling、相位留痕不收口）。 */
export const DONE_APPROVE_NO_COMMIT = (seq = 1): RulingToolArgs => ({
	file: "c.md",
	seq,
	decision: "approve",
	reason: "产物核对通过。",
});

/**
 * 直接把一条已提交的裁决写入分派记录（相位测试的预置路径；正常路径走 submit_ruling 工具链路）。
 * 用于工具链路到不了的时点（如「跨轮陈旧 ruling」：写入后推轮次，相位应拒绝消费）。
 */
export async function writeRuling(harness: Harness, file: string, ruling: Ruling): Promise<void> {
	await harness.commit(async (tx) => {
		const record = (await tx.doc(RouterDoc)).dispatches[file];
		if (record === undefined) throw new Error(`no dispatch record for ${file}`);
		record.ruling = ruling;
	}, BACKGROUND_CONTEXT);
}
