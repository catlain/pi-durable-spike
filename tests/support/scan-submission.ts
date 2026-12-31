// 扫描提交注入 helper（tests；批 T 任务 6.18，design D17）。
// 结论不再走「回答末尾 JSON 文本」：集成测试以「已提交」形态直接写 doc.scanSubmission——
// writeScanSubmission 在 sleeping 态调用（round 现取 doc.round = 下一轮轮次），配合 nextRound 精确
// 对应下一轮的 dispatch 相位；openRouterHarness 的 scanSubmission 选项负责 resume 前的首轮注入。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RouterDoc } from "../../durable-ext/router-doc";
import type { ScanSubmissionPayload } from "./scan-fixtures";
import { nowClock, type RouterOpened } from "./router-harness";

/** 把提交载荷写入 doc.scanSubmission，round 取写入时点的 doc.round（sleeping 态 = 下一轮轮次）。 */
export async function writeScanSubmission(opened: RouterOpened, payload: ScanSubmissionPayload): Promise<void> {
	await opened.harness.commit(
		async (tx) => {
			const doc = await tx.doc(RouterDoc);
			doc.scanSubmission = { ...payload, round: doc.round, submittedAt: nowClock() };
		},
		BACKGROUND_CONTEXT,
	);
}
