// background anchor task（change durable-router-owner-worker；原 owner-worker.ts 迁出，任务 6.7 删除
// worker 形态后 per-dispatch / per-call anchor 共用本定义）。
// 形态（官方例 22 app.subagent-anchor 同构）：conversation-owned + background: true、创建即落 terminal，
// 同一定义可创建多个实例——task 只承担 ownership 归属与 abort/idle 边界（background 边界内的工作
// 不随拥有者会话的 abort 被杀，spec durable-session-hierarchy「owner / 子会话 ownership 经 background anchor」）。
// 消费点：router-dispatch.ts（per-dispatch anchor，owner 会话）、subagent.ts（per-call anchor，子会话）。
import { defineTask } from "@earendil-works/pi-durable";

export const Anchor = defineTask<null, { phase: "done" }, null>({
	name: "workbench.anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_task, runtime, ctx) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});
