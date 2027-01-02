// router 模块接线层（change durable-router-owner-worker：任务 1.1/1.2/1.3 建骨架，§3a 拆分后收敛）。
// 状态/分派 doc 与共享常量在 router-doc.ts，常驻 phase 循环在 router-loop.ts（§3a 任务 3.1/3.2）；
// 本文件保留：既有导出面的 re-export（question.ts / question-harness.ts / workbench.ts 的引用路径不变）、
// 启动期幂等创建逻辑（任务 1.3）与扩展注册。
import type { Context } from "@earendil-works/chord/context";
import {
	configure,
	defineExtension,
	type ConversationId,
	type Harness,
	type ModelRef,
	type TaskId,
} from "@earendil-works/pi-durable";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";
import { ROUTER_INSTRUCTIONS } from "./router-instructions.ts";
import { RouterLoop } from "./router-loop.ts";
import { RouterScanSubmitExtension } from "./router-submit.ts";
import { OwnerReportExtension } from "./subagent.ts";

// 既有导出面保持兼容（§3a 拆分：定义挪到 router-doc.ts / router-loop.ts，路径不变）
export { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";
export type { DispatchRecord } from "./router-doc.ts";
export { ROUTER_PERIOD_MS } from "./router-doc.ts";
export { RouterLoop } from "./router-loop.ts";
export type { RouterLoopState } from "./router-doc.ts";

/**
 * 启动期幂等创建 router 会话与常驻任务（任务 1.3；spec 场景「router 常驻任务已 terminal 时启动重建」）：
 * 状态 doc 已记且任务仍 live（state.status !== "terminal"）→ 复用；已 terminal 或不存在 →
 * 单一 commit 内新建会话（ownerless 顶层 + configure model）与常驻任务
 * （conversation-owned + background: true）并写回状态 doc（含任务 3.2 的扫描事实源 cwd）。
 * options.autoStart：是否启用常驻循环向 router 会话提交「扫一轮」input（任务 3.1 的 doc.enabled 门控）——
 * 真实宿主传 true；测试 / 夹具不传（缺省 false，RouterLoop 维持骨架行为不碰对话）。复用分支同样回写，
 * 保证存量 doc（老版本写入、无 enabled 字段）在宿主重启后也启用。
 * 两分支均 configure instructions = ROUTER_INSTRUCTIONS（任务 3.8，design D12：router 的判断口径由
 * 会话 instructions 承载，SHALL NOT 只靠每轮扫描输入尾部的输出契约；复用分支幂等重配——与既有
 * extensions.remove 同款「每次启动补一次」，指令更新对存量会话生效，spec 场景「存量 router 会话获得
 * 更新后的判断口径」）。
 */
export async function ensureRouterSession(
	harness: Harness,
	options: {
		readonly model: ModelRef;
		/** owner 会话模型；缺省 = model（D9 原三层统一形态）。 */
		readonly ownerModel?: ModelRef;
		readonly context: Context;
		readonly cwd?: string;
		readonly autoStart?: boolean;
	},
): Promise<{ conversationId: ConversationId; taskId: TaskId; reused: boolean }> {
	const { model, context } = options;
	const ownerModel = options.ownerModel ?? model;
	const cwd = options.cwd ?? DEFAULT_ROUTER_CWD;
	const enabled = options.autoStart ?? false;
	const doc0 = await harness.snapshot(RouterDoc, context);
	const existing =
		doc0?.routerTaskId !== undefined ? await harness.getTask(doc0.routerTaskId, context) : undefined;
	const conversationId = doc0?.routerConversationId;
	const taskId = doc0?.routerTaskId;
	if (
		// doc0 !== undefined：控制流上 existing !== undefined 已蕴含它（existing 只在 doc0?.routerTaskId
		// 有值时才非 undefined），TS 收窄不了跨变量蕴含，显式判空（恒真，零行为变更）。
		doc0 !== undefined &&
		existing !== undefined &&
		existing.state.status !== "terminal" &&
		conversationId !== undefined &&
		taskId !== undefined
	) {
		if (doc0.enabled !== enabled || doc0.cwd !== cwd || doc0.model !== model || doc0.ownerModel !== ownerModel) {
			// 复用但门控/事实源根目录/模型有变：小 commit 回写（幂等）
			await harness.commit(async (tx) => {
				const doc = await tx.doc(RouterDoc);
				doc.enabled = enabled;
				doc.cwd = cwd;
				doc.model = model;
				doc.ownerModel = ownerModel;
			}, context);
		}
		// router 是调度与审查面：不持有 owner 回报写侧（report_to_router，批 R2 任务 6.11 从 SubagentExtension
		// 拆出 OwnerReportExtension——subagent 派发面 router 保留：review / verify / archive 的审查子代理由
		// router 经 subagent 派，design D15 ②）；同时持有扫描结论提交工具（批 T 任务 6.18，design D17：
		// submit_scan_result 只装 router 会话）。幂等 configure 每次启动补一次，覆盖扩展安装前创建的老会话，
		// 并重配当前判断口径 instructions（任务 3.8，D12）。
		await harness.commit(async (tx) => {
			await configure(tx, conversationId, {
				// model 一并重配：上方复用分支只回写 doc.model，不配会话自身的 agent.model；model 变更（如 2026-01-02
				// deepseek → GLM）时会话会继续跑旧模型。幂等，每次启动同值无副作用
				model,
				instructions: ROUTER_INSTRUCTIONS,
				extensions: { remove: [OwnerReportExtension], add: [RouterScanSubmitExtension] },
			});
		}, context);
		return { conversationId, taskId, reused: true };
	}
	const created = await harness.commit(async (tx) => {
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		await configure(tx, conv.id, {
			model,
			instructions: ROUTER_INSTRUCTIONS,
			extensions: { remove: [OwnerReportExtension], add: [RouterScanSubmitExtension] },
		});
		const loopId = await tx.createTask(RouterLoop, null, {
			ownership: { kind: "conversation" },
			conversationId: conv.id,
			background: true,
		});
		const doc = await tx.doc(RouterDoc);
		// 首轮轮次基准对齐（批 T 任务 6.18）：submit_scan_result 与 dispatch 相位都以 doc.round 为「本轮」
		// 判定基准，而 RouterLoop 的 initial checkpoint round = 1、sleeping 相位每轮同步 doc.round = 下一
		// 轮轮次——新建时不补齐则首轮 doc.round = 0 与「第 1 轮扫描」错位，提交与派单永远对不上。
		doc.round = 1;
		doc.routerConversationId = conv.id;
		doc.routerTaskId = loopId;
		doc.cwd = cwd;
		doc.enabled = enabled;
		doc.model = model;
		doc.ownerModel = ownerModel;
		// 新建常驻任务：清掉旧任务排下的下一轮扫描时刻（任务 3.10，design D13）——否则新任务的前几轮会被
		// 判成「提前唤醒」只走 gate 不扫描，直到那个时刻过去
		delete doc.nextScanAt;
		return { conversationId: conv.id, taskId: loopId };
	}, context);
	return { ...created, reused: false };
}

export const RouterExtension = defineExtension({ name: "workbench-router", tasks: [RouterLoop] });
