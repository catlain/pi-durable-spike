// router 提交工具（change durable-router-owner-worker 批 T，design D17）：router 会话发给程序的结构化结论
// 一律出口自检——submit_scan_result（扫描结论，任务 6.18）与 submit_ruling（阶段请示裁决 / done 完成检查，
// 任务 6.20）两个工具：工具内按标准（scan-contract.ts validateScanSubmission / gate-contract.ts
// validateRuling，标准单源）逐条校验，不合格当场返回精确到字段与序号的中文错误清单（不写 doc，模型当轮
// 看到错误、修正后重调，同轮可多次重提）；合格才在 api.commit 内写 doc（扫描侧 RouterDoc.scanSubmission、
// 裁决侧 DispatchRecord.ruling），相位只读校验通过的结果，不解析回答文本。
// - 两工具 execute 开头校验调用方会话 = router 会话（doc.routerConversationId）：工具级授权边界，不依赖
//   各建会话处 remove 扩展（design D17；owner / 网页手建会话拿到工具也调不动）。
// - replay: "unsafe"（同 report_to_router 先例）：重放会覆写 doc 内对应字段，中断后模型重调即可。
// - 本扩展只装进 router 会话（ensureRouterSession 两分支 configure extensions.add；owner 会话不装，
//   dispatch 建 owner 时显式 remove；网页新建会话 configure 处也 remove）。
import { arr, obj, opt, int, str, type Schema } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { MAX_ACTIVE_DISPATCHES, RouterDoc, DEFAULT_ROUTER_CWD } from "./router-doc.ts";
import { validateRuling } from "./gate-contract.ts";
import { collectInProgressFiles, collectScanFiles } from "./scan-input.ts";
import { validateScanSubmission } from "./scan-contract.ts";

/**
 * 提交本轮扫描结论（submit_scan_result；参数字段与扫描输入「提交方式」段一一对应）。
 * 校验不合格 → 返回「提交被拒绝」+ 全部问题清单（doc 不写）；合格 → 复核 round 后写 doc.scanSubmission，
 * 返回 ok 文本（分类数 / needs_dispatch 数 / to_dispatch 数 / 剩余名额）。
 */
export const submitScanResult = defineTool<
	Schema<{
		round: number;
		classifications: { file: string; category: string; change?: string; note?: string }[];
		to_dispatch: { file: string; reason?: string; route: string; triage_reason?: string }[];
	}>,
	never,
	never
>({
	name: "submit_scan_result",
	description:
		"提交本轮扫描结论（每轮扫描的唯一出口）。完成逐条判断后调用：round = 本轮轮次（输入标题「第 N 轮扫描」的 N）；classifications = 本轮清单每条的四分类结论（resolved / has_change / in_flight / needs_dispatch，has_change 必带 change 名，note 必填一句话理由）；to_dispatch = 全部 needs_dispatch 条目的派单选择，按「最该派 → 最不该派」排列、一条不漏（每项 route = quick_fix | change，reason 与 triage_reason 必填）。带 [进行中] 标注（in_progress）的条目必须归 in_flight 且不得列入 to_dispatch。程序逐条校验：被拒绝时返回具体问题清单，逐条修正后重新调用本工具（同轮可多次重提），直到返回成功；未成功提交 = 本轮无结论、不派单。成功后请立即结束本轮。",
	parameters: obj({
		round: int(),
		classifications: arr(
			obj({
				file: str(),
				category: str(),
				change: opt(str()),
				note: opt(str()),
			}),
		),
		to_dispatch: arr(
			obj({
				file: str(),
				reason: opt(str()),
				route: str(),
				triage_reason: opt(str()),
			}),
		),
	}),
	replay: "unsafe",
	async execute(args, api, ctx) {
		const doc = await api.snapshot(RouterDoc, ctx);
		// 工具级授权（design D17）：submit_* 只供 router 会话使用——授权边界在工具本身，不依赖各建会话处 remove 扩展
		if (doc?.routerConversationId !== api.conversationId) {
			return { output: [{ type: "text", text: "submit_scan_result 只供 router 会话使用。" }] };
		}
		const round = doc?.round ?? 0;
		const cwd = doc?.cwd ?? DEFAULT_ROUTER_CWD;
		const verdict = validateScanSubmission(
			{ round: args.round, classifications: args.classifications, to_dispatch: args.to_dispatch },
			{ round, scanFiles: collectScanFiles(cwd), inProgressFiles: collectInProgressFiles(cwd) },
		);
		if (!verdict.ok) {
			// 不合格：返回全部问题（精确到字段与序号），不写 doc——模型当轮修正后重提（design D17 ③）
			return {
				output: [
					{ type: "text", text: `提交被拒绝，按下列问题修正后重新提交 submit_scan_result：\n- ${verdict.errors.join("\n- ")}` },
				],
			};
		}
		// 合格：commit 回调外取时刻（runtime clock），line 内复核 round 后写 doc（strict JSON 安全：
		// verdict.value 已规整，无值键不落）
		const submittedAt = api.now();
		const committed = await api.commit(async (tx) => {
			const d = await tx.doc(RouterDoc);
			if (d.round !== args.round) return undefined;
			d.scanSubmission = { ...verdict.value, submittedAt };
			return true;
		}, ctx);
		if (committed === undefined) {
			return {
				output: [
					{ type: "text", text: `提交被拒绝：本轮轮次已推进（doc.round ≠ ${args.round}），本轮结论作废，等下一轮扫描输入再提交。` },
				],
			};
		}
		const needsCount = verdict.value.classifications.filter((item) => item.category === "needs_dispatch").length;
		const activeDispatches = Object.values(doc?.dispatches ?? {}).filter((record) => record.status !== "closed").length;
		const freeSlots = Math.max(MAX_ACTIVE_DISPATCHES - activeDispatches, 0);
		return {
			output: [
				{
					type: "text",
					text: `已提交第 ${args.round} 轮扫描结论：分类 ${verdict.value.classifications.length} 条（needs_dispatch ${needsCount} 条）、派单选择 ${verdict.value.toDispatch.length} 条；剩余派单名额 ${freeSlots}。请立即结束本轮，等待下一轮扫描输入或请示输入。`,
				},
			],
		};
	},
});

/**
 * 提交一次阶段请示裁决 / done 完成检查结论（submit_ruling；参数与输入尾段「裁决提交方式」一一对应）。
 * 校验不合格 → 返回「提交被拒绝」+ 全部问题清单（doc 不写）；合格 → commit 内复核（分派仍 awaiting_gate
 * 且请示序号未变）后写 dispatches[file].ruling，返回 ok 文本（decision + reason 回显；ask_user 说明转待用户）。
 */
export const submitRuling = defineTool<
	Schema<{
		file: string;
		seq: number;
		decision: string;
		reason: string;
		next?: string;
		question?: string;
		commit?: { files: string[]; message: string };
	}>,
	never,
	never
>({
	name: "submit_ruling",
	description:
		"提交一次阶段请示的裁决（每条请示的唯一出口；完成检查 done 同样经它提交）。file = 请示输入里列的条目文件名，seq = 请示序号；decision = approve | reject | ask_user，reason 必填一句话理由；approve 时非 done、非 stage_done(apply) 的请示必填 next（给 owner 的下一步说明）；ask_user 必填 question；done 检查与 stage_done(apply)（verify 通过）的 approve 必填 commit = { files: 本条目产物绝对路径数组, message: 提交说明 }。程序逐条校验：被拒绝时返回具体问题清单，逐条修正后重新调用本工具（同轮可多次重提），直到返回成功；未成功提交 = 本次请示留待下次唤醒重试。",
	parameters: obj({
		file: str(),
		seq: int(),
		decision: str(),
		reason: str(),
		next: opt(str()),
		question: opt(str()),
		commit: opt(obj({ files: arr(str()), message: str() })),
	}),
	replay: "unsafe",
	async execute(args, api, ctx) {
		const doc = await api.snapshot(RouterDoc, ctx);
		// 工具级授权（design D17）：submit_* 只供 router 会话使用
		if (doc?.routerConversationId !== api.conversationId) {
			return { output: [{ type: "text", text: "submit_ruling 只供 router 会话使用。" }] };
		}
		const verdict = validateRuling(args, { record: doc?.dispatches[args.file], round: doc?.round ?? 0 });
		if (!verdict.ok) {
			// 不合格：返回全部问题（精确到字段），不写 doc——模型当轮修正后重提（design D17）
			return {
				output: [
					{ type: "text", text: `提交被拒绝，按下列问题修正后重新提交 submit_ruling：\n- ${verdict.errors.join("\n- ")}` },
				],
			};
		}
		// 合格：commit 回调外取时刻（runtime clock），line 内复核前置状态后写 doc（strict JSON 安全：
		// verdict.value 已规整，无值键不落）。awaiting_merge 上的裁决 = 合并后归档裁决（design D9 批 F §5.2：
		// 触发时分派已离开 awaiting_gate；同一请示序号锚定，复用 record.ruling 载体）
		const submittedAt = api.now();
		const committed = await api.commit(async (tx) => {
			const d = await tx.doc(RouterDoc);
			const current = d.dispatches[args.file];
			const statusOk = current?.status === "awaiting_gate" || current?.status === "awaiting_merge";
			if (current === undefined || !statusOk || current.reportSeq !== args.seq) {
				return undefined;
			}
			current.ruling = { ...verdict.value, submittedAt };
			return true;
		}, ctx);
		if (committed === undefined) {
			return {
				output: [
					{ type: "text", text: "提交被拒绝：分派已处置或请示序号已推进，本次裁决作废；请按最新请示重新提交。" },
				],
			};
		}
		// 非 ask_user 传了非空 question：值被忽略（校验输出不含），回执里说明（design D17 ①）
		const ignoredQuestion =
			args.question !== undefined && args.question.trim() !== "" && verdict.value.question === undefined
				? "（已忽略 question：仅 ask_user 使用该字段）"
				: "";
		const askNote = verdict.value.decision === "ask_user" ? " 问题将落盘、分派转待用户答复。" : "";
		return {
			output: [
				{
					type: "text",
					text: `已提交对条目 ${args.file} 请示 #${args.seq} 的裁决：${verdict.value.decision}——${verdict.value.reason}。${askNote}${ignoredQuestion}`,
				},
			],
		};
	},
});

/** 扫描 / 裁决提交扩展（只装 router 会话：ensureRouterSession 两分支 configure add；owner / 网页手建会话不装）。 */
export const RouterScanSubmitExtension = defineExtension({
	name: "workbench-router-submit",
	tools: [submitScanResult, submitRuling],
});
