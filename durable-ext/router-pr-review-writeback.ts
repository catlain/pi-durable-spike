// PR 审查的痕迹写回面（change durable-pr-review-gate 任务 4.2，design D3 / D5；从流程模块拆出
// ——shepherd 200 行阈值，先例「输入组装 / 执行面 / 写回面切分」）。两支程序侧直接处置（不经裁决）：
// ① 门禁红 disposeGateFailures：close + comment（注明哪条红 + 失败全文）→ close 成功才写
//    review.reject 痕迹（gate = 失败摘要；全文在 comment 与 runtime.report，痕迹只存摘要）；
// ② 留人 markManualReviews：程序侧标记（保护路径 / 未定义门禁的仓，design D2 第 3 条），
//    review.manual 痕迹——幂等，下轮不再触发审查。
// 写回纪律（Design Note §7）：close / comment 全部 IO 在 durable commit 外先行完成，commit 内按
// file + status + reportSeq 复核前置状态（重放 / 竞态安全）；strict JSON 条件展开——无值不写键。
// 失败侧（design D8 节奏）：close 失败 → 该 PR 不写痕迹（下轮重跑门禁重试），失败摘要 runtime.report。
import type { Context } from "@earendil-works/chord/context";
import type { PrRecord } from "./dispatch-record.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { RouterDoc } from "./router-doc.ts";
import { closePr } from "./router-pr-dispose.ts";

/** commit 内 apply 的最小形状（DispatchRecord 的写回面；独立类型避免拉全量 import 面）。 */
export type DispatchRecordLike = {
	status: string;
	reportSeq?: number;
	ruling?: unknown;
	note?: string;
	prs?: PrRecord[];
};

/** 写回单源（四支处置共用）：复核 status / reportSeq 后交 apply 改写（重放 / 竞态下不写到已变化的分派）。 */
export async function commitReviewState(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	apply: (record: DispatchRecordLike) => void,
	ctx: Context,
): Promise<void> {
	await runtime.commit(
		async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[file];
			if (current === undefined || current.status !== "awaiting_merge" || current.reportSeq !== seq) {
				return undefined;
			}
			apply(current);
			return undefined;
		},
		ctx,
	);
}

/** 按 url 找写回目标（prs 内无该 url = 竞态下已被并发写回改走——apply 内静默跳过）。 */
export function prByUrl(record: DispatchRecordLike, url: string): PrRecord | undefined {
	return (record.prs ?? []).find((pr) => pr.url === url);
}

/** 摘要截断（gate 痕迹 / note 用；全文留 comment 与 runtime.report，痕迹只存前 3 非空行）。 */
export function briefOf(text: string, max = 300): string {
	const firstLines = text.split("\n").filter((line) => line.trim() !== "").slice(0, 3).join(" ⏎ ");
	return firstLines.length > max ? `${firstLines.slice(0, max)}…` : firstLines;
}

/** 门禁红分支的处置输入（disposeGateFailures；target 由流程模块构造）。 */
export type GateFailure = {
	/** PR url（close / comment 的目标）。 */
	readonly url: string;
	/** 仓根（closePr 的运行目录）。 */
	readonly repoRoot: string;
	/** 失败全文（close comment 承载；gate 痕迹记摘要）。 */
	readonly text: string;
};

/** ① 门禁红：close + comment（注明哪条红 + 失败全文）→ close 成功才写 reject 痕迹（gate = 失败摘要）。 */
export async function disposeGateFailures(
	runtime: LoopRuntime,
	round: number,
	file: string,
	seq: number,
	failures: readonly GateFailure[],
	now: () => number,
	ctx: Context,
): Promise<void> {
	const at = now();
	const written: { url: string; gate: string }[] = [];
	const errors: string[] = [];
	for (const failure of failures) {
		const closed = await closePr({
			url: failure.url,
			repoRoot: failure.repoRoot,
			comment: `PR 审查门禁红（第 ${round} 轮，程序侧实跑）：\n${failure.text}`,
		});
		if (!closed.ok) {
			errors.push(`${failure.url}: ${closed.text}`);
			continue;
		}
		written.push({ url: failure.url, gate: `门禁红：${briefOf(failure.text)}` });
	}
	if (errors.length > 0) {
		runtime.report(new Error(`条目 ${file} 门禁红处置部分未完成（${errors.length} 条，PR 保持 open 下轮重试）：\n${errors.join("\n")}`));
	}
	if (written.length === 0) return;
	await commitReviewState(
		runtime,
		file,
		seq,
		(record) => {
			for (const item of written) {
				const pr = prByUrl(record, item.url);
				if (pr === undefined || pr.review !== undefined) continue;
				pr.review = { verdict: "reject", gate: item.gate, at };
			}
		},
		ctx,
	);
}

/** ② 留人输入（markManualReviews；note = 门禁 manual 分支的 note 文案）。 */
export type ManualMark = {
	/** PR url。 */
	readonly url: string;
	/** 留人原因（review.gate 承载）。 */
	readonly note: string;
};

/** ② 留人：review.manual 痕迹写回（幂等不重复触发；无 gh 调用）。 */
export async function markManualReviews(
	runtime: LoopRuntime,
	file: string,
	seq: number,
	manuals: readonly ManualMark[],
	now: () => number,
	ctx: Context,
): Promise<void> {
	if (manuals.length === 0) return;
	const at = now();
	await commitReviewState(
		runtime,
		file,
		seq,
		(record) => {
			for (const item of manuals) {
				const pr = prByUrl(record, item.url);
				if (pr === undefined || pr.review !== undefined) continue;
				pr.review = { verdict: "manual", gate: item.note, at };
			}
		},
		ctx,
	);
}
