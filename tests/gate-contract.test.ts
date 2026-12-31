// validateRuling 逐规则测试（批 T 任务 6.20，design D17 标准单源；原 parseGateRuling 解析测试随解析器删除）。
// 断言面：每条违反生成一条精确到字段的中文错误、全部累积；合格输出规整形态（无值键不落）。
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { validateRuling, type RulingPayload } from "../durable-ext/gate-contract.ts";
import type { DispatchRecord } from "../durable-ext/router-doc.ts";

/** 本测试文件的绝对路径（真实存在，done approve 的 files 合法项用）。 */
const EXISTING_FILE = fileURLToPath(new URL("./gate-contract.test.ts", import.meta.url));
const MISSING_FILE = fileURLToPath(new URL("./definitely-not-here.md", import.meta.url));

/** 最小分派记录：awaiting_gate + reportSeq 3 + stage_done(propose)；overrides 覆盖状态 / 请示类型 / seq。 */
function record(overrides: Partial<DispatchRecord> = {}): DispatchRecord {
	return {
		ownerConversationId: 1 as DispatchRecord["ownerConversationId"],
		anchorTaskId: 1 as DispatchRecord["anchorTaskId"],
		round: 1,
		status: "awaiting_gate",
		reportSeq: 3,
		gate: { kind: "stage_done", stage: "propose" },
		...overrides,
	};
}

/** 基准合格裁决（对 record() 的默认形态：seq 3、approve、next 必带）；overrides 覆盖参数面。 */
function payload(overrides: Record<string, unknown> = {}): RulingPayload {
	return { file: "c.md", seq: 3, decision: "approve", reason: "产物齐备。", next: "进入 apply。", ...overrides };
}

describe("validateRuling · 锚定与三态（批 T 6.20，design D17）", () => {
	it("合格三分支：approve（带 next）/ reject（next 可选）/ ask_user（question 必填）各自规整落值", () => {
		const approve = validateRuling(payload(), { record: record(), round: 7 });
		expect(approve).toEqual({
			ok: true,
			value: { seq: 3, round: 7, decision: "approve", reason: "产物齐备。", next: "进入 apply。" },
		});
		const reject = validateRuling(payload({ decision: "reject", next: undefined }), { record: record(), round: 7 });
		expect(reject).toEqual({ ok: true, value: { seq: 3, round: 7, decision: "reject", reason: "产物齐备。" } });
		const ask = validateRuling(
			payload({ decision: "ask_user", next: undefined, question: "取舍判不了，请给方向。" }),
			{ record: record(), round: 7 },
		);
		expect(ask).toEqual({
			ok: true,
			value: { seq: 3, round: 7, decision: "ask_user", reason: "产物齐备。", question: "取舍判不了，请给方向。" },
		});
	});

	it("分派不存在 / 非 awaiting_gate / seq 不符：各一条精确错误", () => {
		expect(validateRuling(payload(), { record: undefined, round: 7 }).ok).toBe(false);
		expect(validateRuling(payload(), { record: undefined, round: 7 })).toMatchObject({
			errors: [expect.stringContaining("没有对应的分派记录")],
		});
		const dispatching = validateRuling(payload(), { record: record({ status: "dispatched" }), round: 7 });
		expect(dispatching).toMatchObject({ errors: [expect.stringContaining("awaiting_gate")] });
		const stale = validateRuling(payload({ seq: 2 }), { record: record(), round: 7 });
		expect(stale).toMatchObject({ errors: [expect.stringContaining("seq 必须等于当前请示序号 3")] });
	});

	it("decision 越界：不在三态内被拒", () => {
		const verdict = validateRuling(payload({ decision: "maybe" }), { record: record(), round: 7 });
		expect(verdict).toMatchObject({ errors: [expect.stringContaining("不在 approve | reject | ask_user 之内")] });
	});

	it("reason 为空 / 超 500 字：各一条", () => {
		const empty = validateRuling(payload({ reason: "" }), { record: record(), round: 7 });
		expect(empty).toMatchObject({ errors: [expect.stringContaining("reason 缺失")] });
		const long = validateRuling(payload({ reason: "长".repeat(501) }), { record: record(), round: 7 });
		expect(long).toMatchObject({ errors: [expect.stringContaining("reason 超过 500 字")] });
	});

	it("ask_user 缺 question 被拒；非 ask_user 带 question 被忽略（value 无 question）", () => {
		const missing = validateRuling(payload({ decision: "ask_user", next: undefined, question: undefined }), {
			record: record(),
			round: 7,
		});
		expect(missing).toMatchObject({ errors: [expect.stringContaining("question 缺失")] });
		const ignored = validateRuling(payload({ question: "顺手一问" }), { record: record(), round: 7 });
		expect(ignored).toMatchObject({ ok: true, value: { decision: "approve", next: "进入 apply。" } });
		expect((ignored as { value: { question?: string } }).value.question).toBeUndefined();
	});

	it("非 done 的 approve 缺 next 被拒；done 的 approve 改查 commit（next 可选）", () => {
		const stage = validateRuling(payload({ next: undefined }), { record: record(), round: 7 });
		expect(stage).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
		const done = validateRuling(
			{ ...payload({ next: undefined, commit: { files: [EXISTING_FILE], message: "test: x" } }), next: undefined },
			{ record: record({ gate: { kind: "done" } }), round: 7 },
		);
		expect(done).toMatchObject({ ok: true, value: { commit: { files: [EXISTING_FILE], message: "test: x" } } });
	});

	it("done 的 approve：缺 commit / files 空 / 相对路径 / 文件不存在 / message 空，各一条精确错误", () => {
		const ctx = { record: record({ gate: { kind: "done" } }), round: 7 };
		const noCommit = validateRuling(payload({ next: undefined, commit: undefined }), ctx);
		expect(noCommit).toMatchObject({ errors: [expect.stringContaining("commit 缺失")] });
		const emptyFiles = validateRuling(payload({ next: undefined, commit: { files: [], message: "m" } }), ctx);
		expect(emptyFiles).toMatchObject({ errors: [expect.stringContaining("commit.files 必须是非空数组")] });
		const relative = validateRuling(payload({ next: undefined, commit: { files: ["tests/x.md"], message: "m" } }), ctx);
		expect(relative).toMatchObject({ errors: [expect.stringContaining("不是绝对路径")] });
		const missing = validateRuling(payload({ next: undefined, commit: { files: [MISSING_FILE], message: "m" } }), ctx);
		expect(missing).toMatchObject({ errors: [expect.stringContaining("指向的文件不存在")] });
		const noMessage = validateRuling(payload({ next: undefined, commit: { files: [EXISTING_FILE], message: "" } }), ctx);
		expect(noMessage).toMatchObject({ errors: [expect.stringContaining("commit.message 缺失")] });
	});

	it("多违反累积：一次列出全部问题（不首错即停）", () => {
		const verdict = validateRuling(
			payload({ seq: 2, decision: "ask_user", reason: "", question: undefined, next: undefined }),
			{ record: record({ status: "dispatched" }), round: 7 },
		);
		expect(verdict.ok).toBe(false);
		const errors = (verdict as { errors: string[] }).errors;
		expect(errors.some((e) => e.includes("awaiting_gate"))).toBe(true);
		expect(errors.some((e) => e.includes("seq 必须等于"))).toBe(true);
		expect(errors.some((e) => e.includes("reason 缺失"))).toBe(true);
		expect(errors.some((e) => e.includes("question 缺失"))).toBe(true);
		expect(errors).toHaveLength(4);
	});
});

describe("validateRuling · 合并后归档语境（批 F §5.2，design D9：awaiting_merge 分支）", () => {
	/** 归档语境记录：awaiting_merge + reportSeq 3 + 旧 stage_done(apply) gate 残留（publishAndMarkAwaitingMerge 后形态）。 */
	function archiveRecord(overrides: Partial<DispatchRecord> = {}): DispatchRecord {
		return record({ status: "awaiting_merge", gate: { kind: "stage_done", stage: "apply" }, ...overrides });
	}

	it("approve 不附 commit 也合格（归档提交由命令自身完成）；value 不含 commit、next 必填保留", () => {
		const verdict = validateRuling(payload(), { record: archiveRecord(), round: 7 });
		expect(verdict).toEqual({
			ok: true,
			value: { seq: 3, round: 7, decision: "approve", reason: "产物齐备。", next: "进入 apply。" },
		});
	});

	it("归档 approve 缺 next 仍被拒（不附 commit ≠ 免 next）", () => {
		const verdict = validateRuling(payload({ next: undefined }), { record: archiveRecord(), round: 7 });
		expect(verdict).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
	});

	it("归档 reject 合格；awaiting_merge 的 seq 锚定不变", () => {
		const verdict = validateRuling(payload({ decision: "reject", next: undefined }), { record: archiveRecord(), round: 7 });
		expect(verdict).toMatchObject({ ok: true, value: { decision: "reject" } });
		const stale = validateRuling(payload({ seq: 2 }), { record: archiveRecord(), round: 7 });
		expect(stale).toMatchObject({ errors: [expect.stringContaining("seq 必须等于当前请示序号 3")] });
	});

	it("回归：awaiting_gate 上 stage_done(apply) 的 approve 仍必填 commit（归档分支不放宽其他校验）", () => {
		const verdict = validateRuling(payload({ next: undefined, commit: undefined }), { record: record({ gate: { kind: "stage_done", stage: "apply" } }), round: 7 });
		expect(verdict).toMatchObject({ errors: [expect.stringContaining("commit 缺失")] });
	});
});
