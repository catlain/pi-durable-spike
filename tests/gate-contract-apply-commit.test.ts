// validateRuling · stage_done(apply) 的 approve 必填提交计划（change durable-router-pr-gate 任务 3.3，
// spec「change route 的提交计划」：与 done 完成检查 approve 同标准，validateRuling 单源校验）。
// 断言面（随批测试⑨）：
// - apply approve 缺 commit → 精确问题清单（含「verify 通过（stage_done apply）」文案）；next 不再强制
//   （错误清单无 next 缺失）；
// - apply approve 带合法 commit → 通过（value.commit 规整；next 缺席也通过）；
// - apply approve 的 commit 形态非法各一例：files 空 / 相对路径 / 文件不存在 / message 空；
// - 口径不变：propose 的 approve 仍必填 next（commit 被忽略）；apply 的 reject / ask_user 不查 commit；
//   done 的 approve 既有口径在 gate-contract.test.ts 覆盖，此处不重复。
// record / payload helper 与 gate-contract.test.ts 同形态（overrides 覆盖 stage）。
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateRuling, type RulingPayload } from "../durable-ext/gate-contract.ts";
import type { DispatchRecord } from "../durable-ext/router-doc.ts";

/** 本测试文件自身（真实存在，commit.files 合法项用）。 */
const EXISTING_FILE = fileURLToPath(new URL("./gate-contract-apply-commit.test.ts", import.meta.url));
const MISSING_FILE = fileURLToPath(new URL("./definitely-not-here.md", import.meta.url));

/** 最小分派记录：awaiting_gate + reportSeq 3 + stage_done(apply)；overrides 覆盖状态 / 请示类型 / seq / stage。 */
function record(overrides: Partial<DispatchRecord> = {}): DispatchRecord {
	return {
		ownerConversationId: 1 as DispatchRecord["ownerConversationId"],
		anchorTaskId: 1 as DispatchRecord["anchorTaskId"],
		round: 1,
		status: "awaiting_gate",
		reportSeq: 3,
		gate: { kind: "stage_done", stage: "apply" },
		...overrides,
	};
}

/** 基准裁决（seq 3、approve）；overrides 覆盖参数面。 */
function payload(overrides: Record<string, unknown> = {}): RulingPayload {
	return { file: "c.md", seq: 3, decision: "approve", reason: "验证全绿。", ...overrides };
}

describe("validateRuling · stage_done(apply) 的 verify approve 必填 commit（任务 3.3）", () => {
	it("⑨ 缺 commit → 精确问题清单；next 不再强制（错误清单无 next 缺失）", () => {
		const verdict = validateRuling(payload({ next: undefined, commit: undefined }), { record: record(), round: 7 });
		expect(verdict.ok).toBe(false);
		const errors = (verdict as { errors: string[] }).errors;
		expect(errors).toContain("commit 缺失：完成检查（done）或 verify 通过（stage_done apply）的 approve 必须附提交计划 { files, message }");
		expect(errors.some((e) => e.includes("next 缺失"))).toBe(false);
	});

	it("⑨ 带合法 commit → 通过（value.commit 规整；next 缺席也通过）", () => {
		const verdict = validateRuling(
			payload({ next: undefined, commit: { files: [EXISTING_FILE], message: "opsx(apply): change y 产物落地" } }),
			{ record: record(), round: 7 },
		);
		expect(verdict).toEqual({
			ok: true,
			value: {
				seq: 3,
				round: 7,
				decision: "approve",
				reason: "验证全绿。",
				commit: { files: [EXISTING_FILE], message: "opsx(apply): change y 产物落地" },
			},
		});
	});

	it("⑨ commit 形态非法各一例：files 空 / 相对路径 / 文件不存在 / message 空", () => {
		const base = { next: undefined };
		const emptyFiles = validateRuling(payload({ ...base, commit: { files: [], message: "m" } }), { record: record(), round: 7 });
		expect(emptyFiles).toMatchObject({ errors: [expect.stringContaining("commit.files 必须是非空数组")] });
		const relative = validateRuling(payload({ ...base, commit: { files: ["tests/x.md"], message: "m" } }), { record: record(), round: 7 });
		expect(relative).toMatchObject({ errors: [expect.stringContaining("不是绝对路径")] });
		const missing = validateRuling(payload({ ...base, commit: { files: [MISSING_FILE], message: "m" } }), { record: record(), round: 7 });
		expect(missing).toMatchObject({ errors: [expect.stringContaining("指向的文件不存在")] });
		const noMessage = validateRuling(payload({ ...base, commit: { files: [EXISTING_FILE], message: "" } }), { record: record(), round: 7 });
		expect(noMessage).toMatchObject({ errors: [expect.stringContaining("commit.message 缺失")] });
	});

	it("口径不变：propose 的 approve 仍必填 next（commit 被忽略）；apply 的 reject / ask_user 不查 commit", () => {
		// propose：approve 查 next（缺 next 被拒）；带 commit 不改变校验路径（commit 被忽略、规整输出不含）
		const propose = record({ gate: { kind: "stage_done", stage: "propose" } });
		const missingNext = validateRuling(payload({ next: undefined, commit: { files: [EXISTING_FILE], message: "m" } }), {
			record: propose,
			round: 7,
		});
		expect(missingNext).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
		const withNext = validateRuling(payload({ next: "进入 apply。", commit: { files: [EXISTING_FILE], message: "m" } }), {
			record: propose,
			round: 7,
		});
		expect(withNext).toMatchObject({ ok: true, value: { decision: "approve", next: "进入 apply。" } });
		expect((withNext as { value: { commit?: unknown } }).value.commit).toBeUndefined();
		// apply 的 reject：next / commit 均可选，通过
		const reject = validateRuling(payload({ decision: "reject", next: undefined, commit: undefined }), { record: record(), round: 7 });
		expect(reject).toMatchObject({ ok: true, value: { decision: "reject" } });
		// apply 的 ask_user：查 question，不查 commit
		const ask = validateRuling(payload({ decision: "ask_user", next: undefined, commit: undefined, question: "取舍请用户裁决。" }), {
			record: record(),
			round: 7,
		});
		expect(ask).toMatchObject({ ok: true, value: { decision: "ask_user", question: "取舍请用户裁决。" } });
	});
});
