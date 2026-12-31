// 会话全量列表（change durable-router-owner-worker 5.1 run5 观察实证）：workbench.index 只登记经网页
// 「新建」的顶层会话，程序创建的 router / owner / subagent 子会话不在其中——网页侧栏看不到它们。
// 本模块枚举 harness 全量会话并标注角色与运行状态，供侧栏「活跃中 / 静止 × router / owner / worker /
// default」分组展示。只读：不改任何 doc、不触发调度。
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, ROOT_CONVERSATION_ID, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { RouterDoc, type DispatchRecord } from "./router-doc.ts";

export type ConversationRole = "router" | "owner" | "worker" | "default";

export type ConversationListing = {
	readonly id: ConversationId;
	readonly title: string;
	readonly role: ConversationRole;
	/** 有 run 在跑（LiveDoc.run 已定义）；park 在 subagent / ask_user 上与常驻任务睡眠都不算 */
	readonly running: boolean;
	/** 一句话现状（分派状态 / 路由 / 常驻任务睡眠时刻），侧栏副标题；无则省略 */
	readonly note?: string;
};

const hhmm = (ms: number): string => {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/**
 * 角色判定（按会话创建者边与 router 状态 doc，不猜语义）：
 * - router：`workbench.router` 记的 router 会话；
 * - owner：状态 doc 分派台账里的 owner 会话；
 * - worker：task-owned 且其 anchor 不在分派台账——subagent 子会话的 per-call anchor（anchor.ts）；
 * - default：其余（网页手建的 ownerless 顶层会话等）；root 会话不列。
 */
export async function listAllConversations(
	harness: Harness,
	context: Context,
	titles: ReadonlyMap<ConversationId, string>,
): Promise<ConversationListing[]> {
	const doc = await harness.snapshot(RouterDoc, context);
	const routerConversationId = doc?.routerConversationId;
	const ownerRecords = new Map<ConversationId, { readonly file: string; readonly record: DispatchRecord }>();
	const dispatchAnchors = new Set<number>();
	for (const [file, record] of Object.entries(doc?.dispatches ?? {})) {
		ownerRecords.set(record.ownerConversationId, { file, record });
		dispatchAnchors.add(record.anchorTaskId);
	}
	// 会话行只在 commit 回调里经 tx 读（Harness 层无列举方法，tests/support/subagent-harness.ts 同款读式 commit）；
	// 只取 id 与 owner（创建者边：task-owned 会话记 { conversationId, taskId }，ownerless 会话无此字段）两个
	// 不可变字段拷出来。root 会话是 harness 自身的顶层会话、不是工作会话——不列。
	const rows = await harness.commit(async (tx) => {
		const acc: Array<{ readonly id: ConversationId; readonly ownerTaskId?: number }> = [];
		let cursor: Parameters<typeof tx.scanConversations>[2] = undefined;
		for (;;) {
			const page = await tx.scanConversations({}, 500, cursor);
			for (const record of page.items) {
				if (record.id === ROOT_CONVERSATION_ID) continue;
				acc.push({
					id: record.id,
					...(record.owner !== undefined ? { ownerTaskId: record.owner.taskId } : {}),
				});
			}
			if (page.next === undefined) return acc;
			cursor = page.next;
		}
	}, context);
	const list = await Promise.all(
		rows.map(async (row): Promise<ConversationListing> => {
			const live = await harness.snapshot(LiveDoc, row.id, context);
			const running = live?.run !== undefined;
			if (row.id === routerConversationId) {
				const task = doc?.routerTaskId !== undefined ? await harness.getTask(doc.routerTaskId, context) : undefined;
				const state = task?.state as { status?: string; until?: unknown } | undefined;
				const until = typeof state?.until === "number" ? `睡眠至 ${hhmm(state.until)}` : undefined;
				return {
					id: row.id,
					title: "Router",
					role: "router",
					running,
					...(state?.status !== undefined ? { note: until ?? `常驻任务 ${state.status}` } : {}),
				};
			}
			const owner = ownerRecords.get(row.id);
			if (owner !== undefined) {
				const { record } = owner;
				const gate = record.gate?.kind !== undefined ? ` · 待裁决：${record.gate.kind}` : "";
				return {
					id: row.id,
					title: `owner · ${owner.file.replace(/\.md$/, "")}`,
					role: "owner",
					running,
					note: `${record.route} · ${record.status} · 第 ${record.round} 轮${gate}`,
				};
			}
			if (row.ownerTaskId !== undefined && !dispatchAnchors.has(row.ownerTaskId)) {
				return { id: row.id, title: "worker · 子代理", role: "worker", running };
			}
			return { id: row.id, title: titles.get(row.id) ?? `会话 #${row.id}`, role: "default", running };
		}),
	);
	return list;
}
