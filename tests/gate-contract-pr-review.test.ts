// validateRuling · awaiting_merge 两语境判定互斥（change durable-pr-review-gate 任务 1.2，design D3）：
// prs[] 存在 state === "open" 且无 review 痕迹的记录 = 审查语境（approve 不要求 commit / next）；
// 否则（含无 prs 旧形态、PR 全 merged、open 但已带 review 痕迹）= 归档语境（approve 必填 next——现行
// 口径保持）。断言面（随既有 gate-contract*.test.ts 形态：独立文件按 change 任务拆，先例
// gate-contract-apply-commit.test.ts）：
// - 同一 gate 残留（stage_done(apply)）下 awaiting_gate 与审查语境行为分裂（互斥面）；
// - 同一 status=awaiting_merge 下加一条待审 PR 即从归档语境翻审查语境；
// - 归档语境口径不变（next 必填、commit 不查、seq 锚定不变）；
// - 审查语境 approve 合格输出 strict JSON 规整（无 next / commit / question 键）。
// record / payload helper 与 gate-contract.test.ts 同形态。
import { describe, expect, it } from "vitest";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { validateRuling, type RulingPayload } from "../durable-ext/gate-contract.ts";
import type { DispatchRecord, PrRecord } from "../durable-ext/dispatch-record.ts";

/** 最小分派记录：awaiting_gate + reportSeq 3 + stage_done(apply)（awaiting_merge 时该 gate 即残留形态）；overrides 覆盖。 */
function record(overrides: Partial<DispatchRecord> = {}): DispatchRecord {
	return {
		ownerConversationId: 1 as ConversationId,
		anchorTaskId: 1 as TaskId,
		round: 1,
		status: "awaiting_gate",
		reportSeq: 3,
		gate: { kind: "stage_done", stage: "apply" },
		...overrides,
	};
}

/** 一条 PR 记录（phase work + open 缺省）；overrides 覆盖状态 / 痕迹。 */
function pr(overrides: Partial<PrRecord> = {}): PrRecord {
	return {
		repo: "pi-backlog",
		repoRoot: "/r",
		branch: "workbench/20270101-aa-pi-backlog",
		phase: "work",
		state: "open",
		...overrides,
	};
}

/** 审查语境记录：awaiting_merge + 一条待审 PR（open 无 review）+ 旧 stage_done(apply) gate 残留。 */
function reviewRecord(overrides: Partial<DispatchRecord> = {}): DispatchRecord {
	return record({ status: "awaiting_merge", prs: [pr()], ...overrides });
}

/** 基准裁决（seq 3、approve、reason 齐备）；overrides 覆盖参数面。 */
function payload(overrides: Record<string, unknown> = {}): RulingPayload {
	return { file: "c.md", seq: 3, decision: "approve", reason: "审查通过。", ...overrides };
}

describe("validateRuling · PR 审查语境与归档语境互斥（任务 1.2，design D3）", () => {
	it("审查语境 approve：不附 next / commit 也合格；value 无 next / commit / question 键（strict JSON 无值不落）", () => {
		const verdict = validateRuling(payload({ next: undefined, commit: undefined }), { record: reviewRecord(), round: 7 });
		expect(verdict).toEqual({
			ok: true,
			value: { seq: 3, round: 7, decision: "approve", reason: "审查通过。" },
		});
	});

	it("互斥面：同一 stage_done(apply) gate 残留，awaiting_gate 必填 commit、审查语境不查 commit", () => {
		// awaiting_gate（verify 待裁决）：approve 缺 commit 被拒（既有口径，任务 3.3）
		const gateCtx = validateRuling(payload({ next: undefined, commit: undefined }), { record: record(), round: 7 });
		expect(gateCtx).toMatchObject({ errors: [expect.stringContaining("commit 缺失")] });
		// 同一 gate 残留翻 awaiting_merge + 待审 PR（审查语境）：缺 commit 缺 next 均不拒
		const reviewCtx = validateRuling(payload({ next: undefined, commit: undefined }), { record: reviewRecord(), round: 7 });
		expect(reviewCtx.ok).toBe(true);
	});

	it("互斥面：同一 status=awaiting_merge，加一条待审 PR 即从归档语境翻审查语境（approve 从必填 next 变不要求）", () => {
		// 无 prs（归档语境旧形态）：approve 缺 next 被拒（现行口径保持）
		const archive = validateRuling(payload({ next: undefined }), { record: record({ status: "awaiting_merge" }), round: 7 });
		expect(archive).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
		// 同一记录加一条待审 PR：同样缺 next 通过（审查语境）
		const review = validateRuling(payload({ next: undefined }), { record: reviewRecord(), round: 7 });
		expect(review).toEqual({ ok: true, value: { seq: 3, round: 7, decision: "approve", reason: "审查通过。" } });
	});

	it("归档语境判定不被误翻：prs 全 merged / open 但带 review 痕迹（含 manual）都不算待审", () => {
		const merged = validateRuling(payload({ next: undefined }), {
			record: record({ status: "awaiting_merge", prs: [pr({ state: "merged" })] }),
			round: 7,
		});
		expect(merged).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
		const reviewed = validateRuling(payload({ next: undefined }), {
			record: record({ status: "awaiting_merge", prs: [pr({ review: { verdict: "approve", at: 1 } })] }),
			round: 7,
		});
		expect(reviewed).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
		const manual = validateRuling(payload({ next: undefined }), {
			record: record({ status: "awaiting_merge", prs: [pr({ review: { verdict: "manual", at: 1 } })] }),
			round: 7,
		});
		expect(manual).toMatchObject({ errors: [expect.stringContaining("next 缺失")] });
		// 待审与其他痕迹混排：只要有一条待审即审查语境
		const mixed = validateRuling(payload({ next: undefined }), {
			record: record({ status: "awaiting_merge", prs: [pr({ number: 8 }), pr({ review: { verdict: "manual", at: 1 } })] }),
			round: 7,
		});
		expect(mixed.ok).toBe(true);
	});

	it("审查语境 reject / ask_user / seq 锚定不变（两语境只分流 approve 的 next / commit 面）", () => {
		const reject = validateRuling(payload({ decision: "reject", next: undefined }), { record: reviewRecord(), round: 7 });
		expect(reject).toMatchObject({ ok: true, value: { decision: "reject", reason: "审查通过。" } });
		const ask = validateRuling(
			payload({ decision: "ask_user", next: undefined, question: "取舍请用户裁决。" }),
			{ record: reviewRecord(), round: 7 },
		);
		expect(ask).toMatchObject({ ok: true, value: { decision: "ask_user", question: "取舍请用户裁决。" } });
		const stale = validateRuling(payload({ seq: 2 }), { record: reviewRecord(), round: 7 });
		expect(stale).toMatchObject({ errors: [expect.stringContaining("seq 必须等于当前请示序号 3")] });
	});

	it("审查语境 approve 带多余 commit / question：被忽略（value 不含，回执口径同既有）", () => {
		const withCommit = validateRuling(
			payload({ next: undefined, commit: { files: ["/tmp/x.md"], message: "m" } }),
			{ record: reviewRecord(), round: 7 },
		);
		expect(withCommit).toMatchObject({ ok: true, value: { decision: "approve" } });
		expect((withCommit as { value: { commit?: unknown; next?: unknown } }).value.commit).toBeUndefined();
		expect((withCommit as { value: { next?: unknown } }).value.next).toBeUndefined();
	});
});
