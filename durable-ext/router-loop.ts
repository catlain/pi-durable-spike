// router 常驻循环状态机（change durable-router-owner-worker §3：任务 3.1–3.4；任务 3.10 修订相位循环）。
// spec durable-router-orchestration「router 周期扫描」与「阶段请示闭环」——phase 循环 scan → dispatch → gate →
// sleeping，round 为全局轮次计数；各 phase 实现体独立成文件，本文件只留接线与 checkpoint 推进：
// - scan（任务 3.1/3.2/3.9）：组装扫描输入（scan-input.ts，含剩余派单名额）并向 router 会话提交「扫一轮」
//   input（requestId `router:scan:<round>`，whenBusy followUp），等本轮 run 结算后才继续（不堆积队列，
//   design D8）；回答条目 id 存入 checkpoint 供 dispatch 解析。提前唤醒判定（design D13 ③）：durable 时钟
//   早于 doc.nextScanAt = 本次轮转由请示 / 答复 signal 触发 → 跳过扫描与派单直接转入 gate；
// - dispatch（任务 3.3 / 3.9）：四分类结论写回 + 按 router 的 to_dispatch 派 owner（router-dispatch.ts）；
// - gate（任务 3.10；批 R1 任务 6.10 改造，design D15 ④）：答复生命周期对账与转交 → 逐条裁决 awaiting_gate
//   请示（done 完成检查优先——approve 附提交计划 → 程序提交 → 收口核销，router-done-gate.ts；普通请示
//   router-gate-resolve.ts；design D6 / D13 / D15）；
// - sleeping（router-sleep.ts）：入睡前复核（gate 之后新到的请示 / 已答复未转交的问题 → 再过一遍 gate，每轮转
//   至多一次）→ 向 router 会话写 pi.reset 清上下文（design D10）→ 同一 commit 同步 doc.round 与 doc.nextScanAt
//   并提交 sleeping——until 下一周期（提前唤醒的轮转回睡取 max(now, nextScanAt)，design D13 ④）；signals
//   含全部 open 问题的 Answer.key 与全部未收口分派「下一次请示」的 GateRequest.key，键带本次轮次代数
//   （durable 的 sleeping 信号键是带截止时间的等待槽位，不可跨周期复用；请示 / 答复 signal 提前唤醒）。
// 跨轮状态只存状态 doc（RouterDoc / QuestionsDoc），会话上下文不承载跨轮事实（design D10）。
import type { Context } from "@earendil-works/chord/context";
import { defineTask, type EntryId } from "@earendil-works/pi-durable";
import {
	activeDispatchCount,
	DEFAULT_ROUTER_CWD,
	MAX_ACTIVE_DISPATCHES,
	ROUTER_PERIOD_MS,
	RouterDoc,
	type RouterLoopState,
} from "./router-doc.ts";
import { runDispatchPhase } from "./router-dispatch.ts";
import { runGatePhase } from "./router-gate.ts";
import { pendingRelayCount } from "./router-relay.ts";
import { enterSleep, unattemptedGateRequests } from "./router-sleep.ts";
import { assembleScanInput } from "./scan-input.ts";

/**
 * router 常驻任务（任务 3.1）：以 conversation-owned + background: true 创建（ensureRouterSession），
 * 长驻 phase 循环，`sleepUntil` 语义（commit 的 status:"sleeping" + until + signals）周期唤醒，checkpoint
 * 含轮次计数。version 保持 1：新增的 gate 相位与 early 标记只出现在新写入的 checkpoint；旧 checkpoint
 * {phase:"scan"|"dispatch"|"sleeping",round:N} 在新 handler 下照常续跑，{phase:"watch"} 由保留的 watch
 * handler 一轮迁入 gate，无需迁移。
 */
export const RouterLoop = defineTask<null, RouterLoopState, null>({
	name: "workbench.router-loop",
	version: 1,
	initial: () => ({ phase: "scan", round: 1 }),
	phases: {
		scan: async (task, runtime, ctx) => {
			const round = task.state.checkpoint.round;
			const doc = await runtime.snapshot(RouterDoc, ctx);
			const conversationId = doc?.routerConversationId;
			// 循环未启用（doc.enabled 缺省 false，宿主经 ensureRouterSession({ autoStart: true }) 启用）或
			// router 会话未接线：维持骨架行为——只提交 sleeping（until 下一周期、checkpoint 带轮次），
			// 不向 router 会话提交「扫一轮」input、不耗模型应答队列。
			if (doc?.enabled !== true || conversationId === undefined) {
				const now = runtime.now();
				await runtime.commit(
					async (tx) => {
						const d = await tx.doc(RouterDoc);
						d.round = round + 1;
						d.nextScanAt = now + ROUTER_PERIOD_MS;
						return {
							status: "sleeping",
							until: now + ROUTER_PERIOD_MS,
							checkpoint: { phase: "scan", round: round + 1 },
						};
					},
					ctx,
				);
				return;
			}
			// 提前唤醒（design D13 ③）：下一轮扫描时刻未到 = 本次轮转由请示 / 答复 signal 触发——跳过扫描与
			// 派单直接转入 gate（不附带一轮完整扫描，周期不被请示打乱）
			const nextScanAt = doc.nextScanAt;
			if (nextScanAt !== undefined && runtime.now() < nextScanAt) {
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "gate", round, early: true } }),
					ctx,
				);
				return;
			}
			const handle = await runtime.conversation(conversationId, ctx);
			if (handle === undefined) {
				// router 会话不存在：跳过对话步骤仍推进循环（gate 只做确定性收口），让任务保持常驻。
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "gate", round } }), ctx);
				return;
			}
			// 一轮扫描输入组装（任务 3.2 + 3.3 / 3.9 输出契约）：两级 backlog open 条目 + 活跃 change 清单 +
			// 剩余派单名额（design D11：契约须告知剩余名额）
			// 活跃分派数：计数单源 activeDispatchCount（批 K 任务 10.2 ② / 10.3 ③）
			const activeDispatches = activeDispatchCount(doc.dispatches ?? {});
			const input = assembleScanInput({
				cwd: doc.cwd ?? DEFAULT_ROUTER_CWD,
				freeSlots: MAX_ACTIVE_DISPATCHES - activeDispatches,
			});
			const submission = await handle.submit(
				{
					type: "input",
					content: `【第 ${round} 轮扫描】以下是本轮扫描输入（程序组装的确定性事实清单）。请读取并完成本轮扫描判断。\n\n${input}`,
					requestId: `router:scan:${round}`,
					whenBusy: "followUp",
				},
				ctx,
			);
			// 等本轮 run 结算（「常驻任务等上一轮结算后才发下一条」，design D8）；回答条目 id 存入
			// checkpoint（unanswered / aborted 等形态无 answer）。注意：durable storage 是 strict JSON，
			// 键存在但值 undefined 会被拒（task_faulted）——条件展开，只写有值键。
			const settled = await submission.wait(ctx);
			const answer: EntryId | undefined = "answer" in settled ? settled.answer : undefined;
			await runtime.commit(
				() => ({
					status: "running",
					checkpoint:
						answer === undefined
							? { phase: "dispatch", round }
							: { phase: "dispatch", round, answer },
				}),
				ctx,
			);
		},
		dispatch: async (task, runtime, ctx) => {
			// 任务 3.3 / 3.9（router-dispatch.ts）：解析回答、写回分类结论、按 to_dispatch 派单；门控 / 解析
			// 失败时 runDispatchPhase 内部留痕跳过，这里只收尾推进。
			const { round, answer } = task.state.checkpoint;
			await runDispatchPhase(runtime, round, answer, ctx);
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "gate", round } }), ctx);
		},
		gate: async (task, runtime, ctx) => {
			// 任务 3.10（router-gate.ts）：done 收口、答复对账与转交、逐条裁决 awaiting_gate 请示；无待裁决 /
			// 接线缺失 / 解析失败时 runGatePhase 内部留痕跳过，这里只收尾进入睡眠 phase（提前唤醒的轮转带
			// early 标记，回睡到原定的下一轮扫描时刻；again = 入睡前复核折回的第二次 gate，标记透传、不再折回）。
			const { round, early, again } = task.state.checkpoint;
			await runGatePhase(runtime, round, ctx);
			await runtime.commit(
				() => ({
					status: "running",
					checkpoint: {
						phase: "sleeping",
						round,
						...(early === true ? { early: true } : {}),
						...(again === true ? { again: true } : {}),
					},
				}),
				ctx,
			);
		},
		watch: async (task, runtime, ctx) => {
			// 老 checkpoint 迁入（批 F / G 的定时复核相位，任务 3.10 已删）：不做复核，只推进到 gate。
			const round = task.state.checkpoint.round;
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "gate", round } }), ctx);
		},
		sleeping: async (task, runtime, ctx) => {
			// 任务 3.1 / 3.10（router-sleep.ts）：入睡前复核 → reset 清上下文 → 组装 signals → 同事务排下一周期并提交
			// sleeping。复核（每轮转至多一次）：gate 相位之后新到、尚未尝试裁决的请示，或已答复尚未转交的问题——
			// 其信号 memo 落在旧代数键上，唤不醒接下来的 sleeping；不睡、再过一遍 gate（early 标记沿用）。
			const { round, early, again } = task.state.checkpoint;
			if (again !== true) {
				const doc = await runtime.snapshot(RouterDoc, ctx);
				if (
					doc?.enabled === true &&
					doc.routerConversationId !== undefined &&
					((await unattemptedGateRequests(runtime, ctx)) > 0 || (await pendingRelayCount(runtime, ctx)) > 0)
				) {
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: { phase: "gate", round, ...(early === true ? { early: true } : {}), again: true },
						}),
						ctx,
					);
					return;
				}
			}
			await enterSleep(runtime, round, early === true, ctx);
		},
	},
	abort: async (_task, runtime, ctx) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});
