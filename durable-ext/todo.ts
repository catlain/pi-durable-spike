// Pi Durable 扩展：todo 工具（照 rpiv-todo 的契约做简化版：同 6 个 action、同 Task 形状、同约束语义）
// 差异：无 TUI overlay / 无 /todos 命令 / 不落会话条目（内存态，按会话隔离）
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, bool, num, obj, opt, oneOf, str, map, unknown, union } from "@earendil-works/pi-schema";

type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";
interface Task {
	id: number;
	subject: string;
	description?: string;
	activeForm?: string;
	status: TaskStatus;
	blockedBy?: number[];
	owner?: string;
	metadata?: Record<string, unknown>;
}
interface TodoState {
	nextId: number;
	tasks: Task[];
}

const states = new Map<number, TodoState>();
function stateOf(conversationId: number): TodoState {
	let state = states.get(conversationId);
	if (!state) {
		state = { nextId: 1, tasks: [] };
		states.set(conversationId, state);
	}
	return state;
}

const err = (text: string) => ({ output: [{ type: "text" as const, text }], details: {}, isError: true });
const ok = (text: string, details: unknown) => ({ output: [{ type: "text" as const, text }], details: details as never });

const STATUSES = ["pending", "in_progress", "completed", "deleted"] as const;

function hasCycle(tasks: Task[]): boolean {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const state = new Map<number, number>(); // 0 未访问 / 1 栈中 / 2 完成
	const dfs = (id: number): boolean => {
		const st = state.get(id) ?? 0;
		if (st === 1) return true;
		if (st === 2) return false;
		state.set(id, 1);
		for (const dep of byId.get(id)?.blockedBy ?? []) if (dfs(dep)) return true;
		state.set(id, 2);
		return false;
	};
	for (const t of tasks) if (dfs(t.id)) return true;
	return false;
}

const createInput = obj({
	subject: str({ description: "Task subject line" }),
	description: opt(str({ description: "Long-form task description" })),
	activeForm: opt(str({ description: "Present-continuous spinner label shown while status is in_progress" })),
	blockedBy: opt(arr(num(), { description: "Existing task ids this item waits on" })),
	owner: opt(str({ description: "Agent/owner assigned to this task" })),
	metadata: opt(map(unknown(), { description: "Arbitrary metadata" })),
});

export const TodoTool = defineExtension({
	name: "todo",
	tools: [
		defineTool({
			name: "todo",
			description:
				"Manage a task list for tracking multi-step progress. Actions: create (new task, or several independent tasks at once via tasks[]), " +
				"update (change status/fields/dependencies), list (all tasks, optionally filtered by status), get (single task details), " +
				"delete (tombstone), clear (reset all). Status: pending → in_progress → completed, plus deleted tombstone. " +
				"Use this to plan and track multi-step work like research, design, and implementation.",
			parameters: obj({
				action: oneOf(["create", "update", "list", "get", "delete", "clear"] as const),
				subject: opt(str({ description: "Task subject line (required for create unless tasks[] is set)" })),
				description: opt(str({ description: "Long-form task description" })),
				activeForm: opt(str({ description: "Present-continuous spinner label shown while status is in_progress" })),
				status: opt(oneOf(STATUSES, { description: "Set this task's status (update); filter (list)" })),
				blockedBy: opt(arr(num(), { description: "Initial blockedBy ids (create only)" })),
				addBlockedBy: opt(arr(num(), { description: "Task ids to add to blockedBy (update only, additive merge)" })),
				removeBlockedBy: opt(arr(num(), { description: "Task ids to remove from blockedBy (update only)" })),
				owner: opt(str({ description: "Agent/owner assigned to this task" })),
				metadata: opt(map(unknown(), { description: "Arbitrary metadata; pass null value for a key to delete that key on update" })),
				id: opt(num({ description: "Task id (required for update, get, delete)" })),
				includeDeleted: opt(bool({ description: "If true, list action returns deleted (tombstoned) tasks as well. Default: false." })),
				tasks: opt(arr(createInput, { description: "Batch create: independent tasks in one call, one-of with subject." })),
			}),
			async execute(args, api) {
				const state = stateOf(api.conversationId);
				const details = { action: args.action, params: args as Record<string, unknown>, tasks: state.tasks, nextId: state.nextId };

				if (args.action === "create") {
					const items = args.tasks ?? (args.subject ? [{ subject: args.subject, description: args.description, activeForm: args.activeForm, blockedBy: args.blockedBy, owner: args.owner, metadata: args.metadata }] : null);
					if (!items || items.length === 0) return err("create 需要 subject 或 tasks[]");
					for (const it of items) for (const dep of it.blockedBy ?? []) if (!state.tasks.some((t) => t.id === dep)) return err(`blockedBy 引用了不存在的任务 #${dep}`);
					for (const it of items) {
						const task: Task = { id: state.nextId++, subject: it.subject, status: "pending" };
						if (it.description !== undefined) task.description = it.description;
						if (it.activeForm !== undefined) task.activeForm = it.activeForm;
						if (it.blockedBy !== undefined) task.blockedBy = [...it.blockedBy];
						if (it.owner !== undefined) task.owner = it.owner;
						if (it.metadata !== undefined) task.metadata = { ...it.metadata };
						state.tasks.push(task);
					}
					if (hasCycle(state.tasks)) return err("blockedBy 形成环");
					return ok(`created ${items.length} task(s): ${items.map((i) => `#${state.nextId - items.length + items.indexOf(i)} ${i.subject}`).join(", ")}`, { ...details, tasks: state.tasks, nextId: state.nextId });
				}

				if (args.action === "list") {
					const visible = state.tasks.filter((t) => (args.includeDeleted ? true : t.status !== "deleted")).filter((t) => (args.status ? t.status === args.status : true));
					if (visible.length === 0) return ok("(no tasks)", details);
					const lines = visible.map((t) => `#${t.id} [${t.status}] ${t.subject}${t.blockedBy?.length ? ` (blockedBy: ${t.blockedBy.join(",")})` : ""}${t.activeForm && t.status === "in_progress" ? ` — ${t.activeForm}` : ""}`);
					return ok(lines.join("\n"), details);
				}

				if (args.action === "get") {
					if (args.id === undefined) return err("get 需要 id");
					const t = state.tasks.find((x) => x.id === args.id);
					if (!t) return err(`任务 #${args.id} 不存在`);
					return ok(JSON.stringify(t, null, 2), details);
				}

				if (args.action === "update") {
					if (args.id === undefined) return err("update 需要 id");
					const t = state.tasks.find((x) => x.id === args.id);
					if (!t) return err(`任务 #${args.id} 不存在`);
					const mutable = ["subject", "description", "activeForm", "status", "owner", "metadata", "addBlockedBy", "removeBlockedBy"] as const;
					if (!mutable.some((k) => (args as Record<string, unknown>)[k] !== undefined)) return err("update 至少需要一个可变字段（status 等）");
					if (args.subject !== undefined) t.subject = args.subject;
					if (args.description !== undefined) t.description = args.description;
					if (args.activeForm !== undefined) t.activeForm = args.activeForm;
					if (args.status !== undefined) t.status = args.status;
					if (args.owner !== undefined) t.owner = args.owner;
					if (args.metadata !== undefined) {
						t.metadata = t.metadata ?? {};
						for (const [k, v] of Object.entries(args.metadata)) {
							if (v === null) delete t.metadata[k];
							else t.metadata[k] = v;
						}
					}
					if (args.addBlockedBy?.length) {
						const set = new Set(t.blockedBy ?? []);
						for (const d of args.addBlockedBy) {
							if (!state.tasks.some((x) => x.id === d)) return err(`blockedBy 引用了不存在的任务 #${d}`);
							set.add(d);
						}
						t.blockedBy = [...set];
					}
					if (args.removeBlockedBy?.length) {
						const set = new Set(t.blockedBy ?? []);
						for (const d of args.removeBlockedBy) set.delete(d);
						t.blockedBy = [...set];
					}
					if (hasCycle(state.tasks)) return err("blockedBy 形成环");
					return ok(`updated #${t.id} [${t.status}] ${t.subject}`, details);
				}

				if (args.action === "delete") {
					if (args.id === undefined) return err("delete 需要 id");
					const t = state.tasks.find((x) => x.id === args.id);
					if (!t) return err(`任务 #${args.id} 不存在`);
					t.status = "deleted";
					return ok(`deleted #${t.id} ${t.subject}`, details);
				}

				if (args.action === "clear") {
					state.tasks = [];
					state.nextId = 1;
					return ok("cleared", { ...details, tasks: [], nextId: 1 });
				}

				return err(`未知 action: ${String(args.action)}`);
			},
		}),
	],
});
