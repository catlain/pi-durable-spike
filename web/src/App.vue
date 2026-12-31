<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from "vue";

// 侧栏全量会话（GET /api/conversations/all：含程序创建的 router / owner / subagent 子会话，带角色与运行状态；
// 字段与 durable-ext/conversation-list.ts 的 ConversationListing 对齐）
type ConvRole = "router" | "owner" | "worker" | "default";
interface AllConv {
	id: number;
	title: string;
	role: ConvRole;
	running: boolean;
	note?: string;
}
interface Settlement {
	status: string;
	reason?: string;
	detail?: unknown;
}
interface Entry {
	id: number;
	kind: string;
	model?: Array<{
		role?: string;
		content?: unknown;
	}>;
}
interface Transcript {
	entries: Entry[];
	running: boolean;
	lastSettlement?: Settlement | null;
}
// 待答问题记录（字段与 durable-ext/question-store.ts 的 QuestionRecord 逐一对齐；
// GET /api/questions 只返回 status === "open" 且等待方任务仍 live 的条目）
interface QuestionRecord {
	id: string;
	taskId: string;
	key: string;
	question: string;
	context: string;
	askedAt: number;
	until: number;
	status: "open" | "answered" | "expired" | "void";
	answer?: string;
	answeredAt?: number;
}

const allConvs = ref<AllConv[]>([]);
const listLoading = ref(false);
const listError = ref<string | null>(null);
// 分组：活跃中（有 run 在跑）/ 静止；组内按角色 router → owner → worker → default，同角色新的在前
const ROLE_ORDER: readonly ConvRole[] = ["router", "owner", "worker", "default"];
const groups = computed(() =>
	(["active", "idle"] as const).map((key) => {
		const items = allConvs.value.filter((c) => c.running === (key === "active"));
		const roles = ROLE_ORDER.map((role) => ({
			role,
			items: items.filter((c) => c.role === role).sort((a, b) => b.id - a.id),
		})).filter((r) => r.items.length > 0);
		return { key, label: key === "active" ? "活跃中" : "静止", count: items.length, roles };
	}),
);
const current = ref<number | null>(null);
const entries = ref<Entry[]>([]);
const running = ref(false);
const settlement = ref<Settlement | null>(null);
const input = ref("");
const logEl = ref<HTMLElement | null>(null);
const error = ref<string | null>(null);
// 问用户通道状态（change durable-router-owner-worker §2b 任务 2.4）
const questions = ref<QuestionRecord[]>([]);
const answerDrafts = ref<Record<string, string>>({});
const answeringId = ref<string | null>(null);
const answerError = ref<string | null>(null);

// ---- 待答问题面板高度（flow durable-workbench-web-ui D1）----
// 底边拖拽条调高；高度记在 localStorage（刷新 / 下次提问沿用）；双击拖拽条在「选定高度」与「最大」间切换。
// 面板是主列 flex 容器里的 shrink-0 项、显式高度，会话日志（flex-1）吃掉剩余空间——面板不被挤压，也不挤压日志。
const PANEL_HEIGHT_KEY = "workbench.questionsPanelHeight";
const PANEL_DEFAULT_PX = 360;
const PANEL_MIN_PX = 96;
// 面板之外至少留给会话头 / 输入区 / 几行日志的高度
const PANEL_HEADROOM_PX = 200;
const panelHeight = ref(PANEL_DEFAULT_PX);
// 用户选定的高度（不是「展开到最大」的那个值）；双击展开后还原到它
let settledHeight = PANEL_DEFAULT_PX;
function panelMax(): number {
	return Math.max(PANEL_MIN_PX, window.innerHeight - PANEL_HEADROOM_PX);
}
function clampPanelHeight(px: number): number {
	return Math.min(Math.max(px, PANEL_MIN_PX), panelMax());
}
function readStoredPanelHeight(): number {
	try {
		const raw = Number(localStorage.getItem(PANEL_HEIGHT_KEY));
		return Number.isFinite(raw) && raw > 0 ? clampPanelHeight(raw) : PANEL_DEFAULT_PX;
	} catch {
		return PANEL_DEFAULT_PX; // localStorage 不可用（隐私模式等）：用默认值
	}
}
function savePanelHeight(px: number): void {
	try {
		localStorage.setItem(PANEL_HEIGHT_KEY, String(Math.round(px)));
	} catch {
		/* 记不住就只在本次会话内生效 */
	}
}
let panelDrag: { pointerId: number; startY: number; startHeight: number } | null = null;
function onPanelDragStart(e: PointerEvent) {
	panelDrag = { pointerId: e.pointerId, startY: e.clientY, startHeight: panelHeight.value };
	try {
		// 指针捕获：拖出拖拽条也收得到 move / up；不支持或合成事件的场合，按 window 上的监听结算
		;(e.currentTarget as HTMLElement | null)?.setPointerCapture?.(e.pointerId);
	} catch {
		/* 同上 */
	}
	document.body.classList.add("select-none");
}
function onPanelDragMove(e: PointerEvent) {
	if (panelDrag === null) return;
	// 往上拖 = 变高
	panelHeight.value = clampPanelHeight(panelDrag.startHeight + (panelDrag.startY - e.clientY));
}
function onPanelDragEnd() {
	if (panelDrag === null) return;
	panelDrag = null;
	if (panelHeight.value < panelMax()) settledHeight = panelHeight.value;
	savePanelHeight(panelHeight.value);
	document.body.classList.remove("select-none");
}
function onPanelHandleDblclick() {
	if (panelHeight.value >= panelMax()) {
		panelHeight.value = clampPanelHeight(settledHeight);
	} else {
		settledHeight = panelHeight.value;
		panelHeight.value = panelMax();
	}
	savePanelHeight(panelHeight.value);
}
function onWindowResize() {
	panelHeight.value = clampPanelHeight(panelHeight.value);
}

async function api(path: string, opts?: RequestInit) {
	const r = await fetch(path, opts);
	if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
	return r.json();
}
const post = (path: string, data: unknown) =>
	api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

// 全量会话列表：挂载时与点「刷新」时读（每秒轮询不重读——全量要逐会话读 LiveDoc，交给用户按需触发）
async function refreshList() {
	listLoading.value = true;
	listError.value = null;
	try {
		const { conversations } = await api("/api/conversations/all");
		allConvs.value = ((conversations ?? []) as Partial<AllConv>[]).map((c) => ({
			id: c.id as number,
			title: c.title ?? `会话 #${c.id}`,
			role: c.role ?? "default",
			running: c.running ?? false,
			...(c.note !== undefined ? { note: c.note } : {}),
		}));
	} catch (e) {
		listError.value = e instanceof Error ? e.message : String(e);
	} finally {
		listLoading.value = false;
	}
}
// 贴底跟随：只有用户本来就停在底部附近（≤ STICK_PX）才跟着新内容滚；用户往上翻看时不抢滚动条，
// 翻回底部后恢复跟随（5.1 run5 观察：每秒轮询把滚动条拽回底部，无法往上翻看）。
// 判定须在 DOM 更新前做——新内容追加后「离底距离」会被撑大，更新后再判就永远不贴底。
const STICK_PX = 40;
let forceStickNext = false;
function stuckToBottom(): boolean {
	const el = logEl.value;
	if (el === null) return true;
	return el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
}
async function refreshTranscript() {
	if (current.value === null) return;
	const stick = forceStickNext || stuckToBottom();
	forceStickNext = false;
	const t: Transcript = await api(`/api/conversations/${current.value}`);
	// entries() 返回的是从新到旧（按 id 降序）；显示习惯是最新的在最下 → 按 id 升序
	entries.value = (t.entries ?? []).slice().sort((a, b) => a.id - b.id);
	running.value = t.running;
	settlement.value = t.lastSettlement ?? null;
	await nextTick();
	if (stick) logEl.value?.scrollTo({ top: logEl.value.scrollHeight });
}
// URL 直达：`#<id>` 打开任意会话——程序创建的会话（router / owner）不在 workbench.index 里、列表中没有，
// 观察它们只能靠 URL（durable-router-owner-worker 5.1 run5 实证）
function idFromHash(): number | null {
	const m = /^#(\d+)$/.exec(location.hash);
	return m ? Number(m[1]) : null;
}
async function openConv(id: number) {
	current.value = id;
	entries.value = [];
	settlement.value = null;
	forceStickNext = true; // 切换会话：从底部开始看（与用户在上一个会话停在哪无关）
	if (idFromHash() !== id) location.hash = String(id);
	await Promise.all([refreshList(), refreshTranscript()]);
}
function onHashChange() {
	const id = idFromHash();
	if (id !== null && id !== current.value) void openConv(id);
}
async function createConv() {
	const title = prompt("会话标题") || "新会话";
	const c = await post("/api/conversations", { title });
	await openConv(c.id);
}
async function send() {
	const text = input.value.trim();
	if (!text || current.value === null) return;
	input.value = "";
	try {
		await post(`/api/conversations/${current.value}/send`, { text });
		await refreshTranscript();
		await refreshList();
	} catch (e) {
		error.value = String(e);
	}
}
async function abort() {
	if (current.value !== null) await post(`/api/conversations/${current.value}/abort`, {});
}

// ---- 问用户通道（GET /api/questions / POST /api/questions/:id/answer，复用现有轮询） ----
async function refreshQuestions() {
	const { questions: list } = await api("/api/questions");
	questions.value = list;
}
// api() 助手的错误形态是 `<status> <响应体文本>`，answer 端点错误响应体统一为 {"error":"..."}
function extractError(e: unknown): string {
	const message = e instanceof Error ? e.message : String(e);
	const m = /^\d+\s+(.+)$/.exec(message);
	if (!m) return message;
	try {
		const parsed = JSON.parse(m[1]) as { error?: unknown };
		if (typeof parsed.error === "string") return parsed.error;
	} catch {
		/* 响应体非 JSON → 原样展示 */
	}
	return m[1];
}
async function answerQuestion(q: QuestionRecord) {
	const text = (answerDrafts.value[q.id] ?? "").trim();
	if (!text || answeringId.value !== null) return;
	answeringId.value = q.id;
	answerError.value = null;
	try {
		// 200 = delivered / duplicate（幂等）；后端已把记录置 answered → 重拉后自然移出待答列表
		await post(`/api/questions/${encodeURIComponent(q.id)}/answer`, { answer: text });
		delete answerDrafts.value[q.id];
		questions.value = questions.value.filter((x) => x.id !== q.id);
		await refreshQuestions();
	} catch (e) {
		answerError.value = extractError(e);
	} finally {
		answeringId.value = null;
	}
}
function remaining(q: QuestionRecord): string {
	const ms = q.until - Date.now();
	if (ms <= 0) return "已到期";
	const min = Math.floor(ms / 60000);
	if (min < 60) return `剩 ${min} 分钟`;
	return `剩 ${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

// entry → 可显示的行（user / assistant / toolCall / toolResult）
interface Row {
	cls: "user" | "assistant" | "toolCall" | "toolResult";
	text: string;
}
function textOf(c: unknown): string {
	if (typeof c === "string") return c;
	if (Array.isArray(c)) return c.map((p: { text?: string }) => p.text ?? "").join("");
	return "";
}
function rowsOf(e: Entry): Row[] {
	const m = e.model?.[0];
	if (!m) return [];
	if (m.role === "user") return [{ cls: "user", text: textOf(m.content) }];
	if (m.role === "assistant") {
		const out: Row[] = [];
		for (const p of (m.content as Array<Record<string, unknown>>) ?? []) {
			if (p.type === "text" && p.text) out.push({ cls: "assistant", text: String(p.text) });
			else if (p.type === "toolCall") out.push({ cls: "toolCall", text: `⚙ ${p.name}(${JSON.stringify(p.arguments)})` });
		}
		return out;
	}
	if (m.role === "toolResult") return [{ cls: "toolResult", text: `→ ${textOf(m.content)}` }];
	return [];
}
function rowClass(cls: Row["cls"]): string {
	switch (cls) {
		case "user":
			return "self-end bg-accent/15 text-ink rounded-lg px-3 py-2 whitespace-pre-wrap break-words max-w-[90%]";
		case "assistant":
			return "self-start bg-raised border border-line rounded-lg px-3 py-2 whitespace-pre-wrap break-words max-w-[90%]";
		case "toolCall":
			return "self-start text-tool-call font-mono text-xs whitespace-pre-wrap break-words";
		case "toolResult":
			return "self-start text-tool-result font-mono text-xs whitespace-pre-wrap break-words max-h-40 overflow-auto";
	}
}

function onKeydown(e: KeyboardEvent) {
	if (e.key === "Enter" && !e.shiftKey) {
		e.preventDefault();
		void send();
	}
}
async function tick() {
	try {
		await refreshTranscript();
	} catch {
		/* 轮询错误忽略（后端可能未起） */
	}
	try {
		await refreshQuestions();
	} catch {
		/* 问题列表拉取失败忽略（后端可能未起 / 无该端点），不拖垮会话轮询 */
	}
}

let timer: ReturnType<typeof setInterval> | undefined;
onMounted(async () => {
	const deep = idFromHash();
	if (deep !== null) current.value = deep;
	window.addEventListener("hashchange", onHashChange);
	panelHeight.value = settledHeight = readStoredPanelHeight();
	// 面板拖拽的 move / up 挂在 window：拖出拖拽条也能结算；未在拖拽时处理函数直接返回
	window.addEventListener("pointermove", onPanelDragMove);
	window.addEventListener("pointerup", onPanelDragEnd);
	window.addEventListener("pointercancel", onPanelDragEnd);
	window.addEventListener("resize", onWindowResize);
	await Promise.all([refreshList(), tick()]);
	timer = setInterval(tick, 1000);
});
onUnmounted(() => {
	clearInterval(timer);
	window.removeEventListener("hashchange", onHashChange);
	window.removeEventListener("pointermove", onPanelDragMove);
	window.removeEventListener("pointerup", onPanelDragEnd);
	window.removeEventListener("pointercancel", onPanelDragEnd);
	window.removeEventListener("resize", onWindowResize);
});
</script>

<template>
	<div class="h-screen flex bg-canvas text-ink text-sm">
		<aside class="w-64 border-r border-line flex flex-col bg-panel">
			<header class="px-3 py-2.5 flex items-center justify-between border-b border-line font-semibold">
				<span class="flex items-center gap-2">
					会话
					<button
						data-testid="conv-refresh"
						class="bg-raised hover:bg-raised-strong text-ink rounded px-2 py-0.5 text-xs cursor-pointer"
						:class="listLoading ? 'opacity-60 cursor-wait' : ''"
						:disabled="listLoading"
						@click="refreshList"
					>
						{{ listLoading ? "刷新中…" : "刷新" }}
					</button>
				</span>
				<button
					class="bg-accent hover:bg-accent-hover text-on-accent rounded px-2.5 py-0.5 text-xs cursor-pointer"
					@click="createConv"
				>
					+ 新建
				</button>
			</header>
			<div class="flex-1 overflow-auto">
				<div v-if="listError" data-testid="conv-error" class="p-3 text-danger text-xs">{{ listError }}</div>
				<template v-for="g in groups" :key="g.key">
					<div
						data-testid="conv-group"
						class="px-3 py-1.5 text-xs font-semibold text-dim bg-canvas/60 border-b border-line"
					>
						{{ g.label }}（{{ g.count }}）
					</div>
					<div v-if="g.roles.length === 0" class="px-3 py-1 text-xs text-faint border-b border-line">无</div>
					<template v-for="r in g.roles" :key="r.role">
						<div data-testid="conv-role" class="px-3 pt-1.5 text-[11px] uppercase tracking-wider text-faint">
							{{ r.role }}
						</div>
						<div
							v-for="c in r.items"
							:key="c.id"
							data-testid="conv-item"
							class="px-3 py-2 border-b border-line cursor-pointer hover:bg-raised"
							:class="c.id === current ? 'bg-raised border-l-2 border-accent' : ''"
							@click="openConv(c.id)"
						>
							<div class="truncate">{{ c.title }}</div>
							<div v-if="c.note" class="text-xs text-dim truncate">{{ c.note }}</div>
						</div>
					</template>
				</template>
				<div v-if="allConvs.length === 0 && !listLoading" class="p-3 text-faint">
					{{ listError ? "列表读取失败" : "还没有会话" }}
				</div>
			</div>
		</aside>

		<main class="flex-1 flex flex-col min-w-0">
			<div class="px-4 py-2.5 border-b border-line text-dim">
				{{ current !== null ? `会话 #${current}` : "选择或新建一个会话" }}
				<span v-if="running" class="ml-2 text-ok">● 运行中…</span>
			</div>
			<!-- 待答问题面板（任务 2.4）：随现有轮询刷新，提交成功后移出列表。
				高度可拖拽（flow durable-workbench-web-ui D1）：面板显式高度 + shrink-0，内容在内层滚动；
				底边拖拽条调高，高度记在 localStorage，双击拖拽条在选定高度与最大之间切换 -->
			<section
				v-if="questions.length > 0"
				data-testid="questions"
				class="border-b border-line bg-panel shrink-0 flex flex-col"
				:style="{ height: `${panelHeight}px` }"
			>
				<div class="flex-1 overflow-auto p-3 pb-2 flex flex-col gap-3">
					<div class="flex items-baseline justify-between gap-3">
						<div class="text-warn text-xs font-semibold">待你回答（{{ questions.length }}）</div>
						<div class="text-faint text-[11px]">拖动底边调高度 · 双击底边展开 / 还原</div>
					</div>
					<div
						v-for="q in questions"
						:key="q.id"
						data-testid="question-item"
						class="rounded border border-warn-line/40 bg-raised p-3 flex flex-col gap-2"
					>
						<div class="whitespace-pre-wrap break-words">{{ q.question }}</div>
						<div v-if="q.context" class="text-xs text-dim whitespace-pre-wrap break-words">{{ q.context }}</div>
						<div class="text-xs text-dim">{{ remaining(q) }} · 提出于 {{ new Date(q.askedAt).toLocaleString() }}</div>
						<form class="flex gap-2 items-start" @submit.prevent="answerQuestion(q)">
							<textarea
								v-model="answerDrafts[q.id]"
								data-testid="question-input"
								placeholder="输入答复，Enter 提交 / Shift+Enter 换行"
								class="flex-1 resize-y min-h-9 max-h-32 px-2.5 py-1.5 rounded border border-line-strong bg-well text-ink focus:border-accent focus:outline-none"
								@keydown.enter.exact.prevent="answerQuestion(q)"
							></textarea>
							<button
								type="submit"
								data-testid="question-submit"
								:disabled="answeringId !== null"
								class="px-3 py-1.5 rounded bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-accent font-medium cursor-pointer"
							>
								{{ answeringId === q.id ? "提交中…" : "答复" }}
							</button>
						</form>
					</div>
					<div v-if="answerError" data-testid="question-error" class="text-xs text-danger">{{ answerError }}</div>
				</div>
				<div
					data-testid="questions-resize-handle"
					title="拖动调整高度；双击展开 / 还原"
					class="h-1.5 shrink-0 cursor-row-resize touch-none bg-line hover:bg-accent transition-colors"
					@pointerdown="onPanelDragStart"
					@dblclick="onPanelHandleDblclick"
				></div>
			</section>
			<div ref="logEl" data-testid="log" class="flex-1 overflow-auto p-4 flex flex-col gap-2.5">
				<template v-for="e in entries" :key="e.id">
					<div v-for="(row, i) in rowsOf(e)" :key="`${e.id}-${i}`" :class="rowClass(row.cls)">{{ row.text }}</div>
				</template>
				<div
					v-if="settlement && settlement.status !== 'done'"
					class="self-start bg-danger/15 border border-danger text-danger rounded px-3 py-2 text-xs whitespace-pre-wrap"
				>
					{{ settlement.status }}: {{ settlement.reason }} {{ settlement.detail ? JSON.stringify(settlement.detail) : "" }}
				</div>
			</div>
			<form class="flex gap-2 p-3 border-t border-line" @submit.prevent="send">
				<textarea
					v-model="input"
					data-testid="input"
					@keydown="onKeydown"
					placeholder="输入消息，Enter 发送 / Shift+Enter 换行"
					class="flex-1 resize-y min-h-11 max-h-48 px-2.5 py-2 rounded border border-line-strong bg-well text-ink focus:border-accent focus:outline-none"
				></textarea>
				<button type="submit" class="px-4 rounded bg-accent hover:bg-accent-hover text-on-accent cursor-pointer">发送</button>
				<button type="button" class="px-4 rounded bg-danger hover:bg-danger-strong text-canvas cursor-pointer" @click="abort">
					停止
				</button>
			</form>
			<div v-if="error" class="px-3 pb-2 text-danger text-xs">{{ error }}</div>
		</main>
	</div>
</template>
