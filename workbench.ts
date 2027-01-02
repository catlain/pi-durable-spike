// Durable Workbench MVP — Pi Durable harness + 最小网页（会话列表 / transcript / 输入框）
// 运行：node workbench.ts   然后浏览器打开 http://127.0.0.1:4173
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { Harness, defineDoc, configure, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { expandCommand } from "./durable-ext/prompt-templates.ts";
import { handleQuestionRequest } from "./durable-ext/question-http.ts";
import { handleAutoMergeRequest } from "./durable-ext/router-auto-merge-http.ts";
import { handleRouterDocRequest } from "./durable-ext/router-doc-http.ts";
import { handlePrCheckRequest } from "./durable-ext/router-pr-http.ts";
import { ensureRouterSession } from "./durable-ext/router.ts";
import { OwnerReportExtension } from "./durable-ext/subagent.ts";
import { RouterScanSubmitExtension } from "./durable-ext/router-submit.ts";
import { reportCliAvailability } from "./durable-ext/cli-check.ts";
import { reportEngineStaleness } from "./durable-ext/engine-staleness.ts";
import { OWNER_MODEL, ROUTER_MODEL } from "./durable-ext/models.ts";
import { createWorkbenchRegistry } from "./durable-ext/workbench-registry.ts";
import { listAllConversations } from "./durable-ext/conversation-list.ts";
import { CLUSTER_ROOT, DURABLE_DATA_DIR, WORKBENCH_HTTP_PORT } from "./durable-ext/paths.ts";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const context = BACKGROUND_CONTEXT;
const PORT = WORKBENCH_HTTP_PORT; // 端口单源 paths.ts（批 K 任务 10.2 ③，smell W7：与 PR 正文 curl 提示共用）
const DB = join(DURABLE_DATA_DIR, "workbench.sqlite"); // durable 数据目录单源 paths.ts（任务 2.1，design D7）
// 模型常量在 durable-ext/models.ts（router / owner 分角色，2027-01-02 用户裁决）

// ─── 模型：复用 pi 的 auth.json ─────────────────────────────────────────────
const authPath = join(homedir(), ".pi", "agent", "auth.json");
const auth = existsSync(authPath) ? JSON.parse(readFileSync(authPath, "utf8")) : {};
const credentials = new InMemoryCredentialStore();
for (const [providerId, cred] of Object.entries(auth)) {
	await credentials.modify(providerId, async () => cred as never);
}
const models = builtinModels({ credentials });

// ─── 会话索引：session 级 doc，顶层会话都登记在这里 ─────────────────────────
type ConversationMeta = { id: ConversationId; title: string; createdAt: number };
const Index = defineDoc<{ conversations: Record<string, ConversationMeta> }>({
	kind: "workbench.index",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ conversations: {} }),
});

// 扩展装配的单一来源在 durable-ext/workbench-registry.ts（与回归用例共用）。5.1 run5 实证：入口漏装
// OwnerReportExtension 时 owner 会话拿不到 report_to_router，而夹具自装扩展的用例全绿拦不住。
const registry = await createWorkbenchRegistry({ codegraph: true });

// 会话工作目录 = 簇根（durable-ext/paths.ts，run5 缺口修复）：挂账层 / 记忆层 / 项目 AGENTS.md / 命令模板 / bash 都落在工作区
const WORKDIR = CLUSTER_ROOT;
const harness = await Harness.open(
	await openNodeSqliteStorage(DB),
	{ models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? WORKDIR }) }, // 任务 2.4（design D4）：按会话 agent cwd，未配置回落 WORKDIR=CLUSTER_ROOT
	context,
);
await harness.root(context, { agent: { model: ROUTER_MODEL } });
// CLI 可用性自检（任务 6.8，design D14 ④）：openspec / node / python 在 PATH，缺项 console 报告（不中止启动）
await reportCliAvailability();
reportEngineStaleness(); // 引擎副本过期自检（任务 6.17，design D16 ②）：banner hash 对 pi-backlog HEAD，漂移则 warn
// 启用调度：崩溃/重启后未完成的 run 自动续跑（只读查看不会启用调度，必须显式 resume）
harness.resume();

// ─── router 会话：启动期幂等创建（change durable-router-owner-worker §1 任务 1.3）──────────
// 状态 doc 已记且常驻任务仍 live → 复用；已 terminal 或不存在 → 单一 commit 新建 router
// 会话（ownerless 顶层 + DEFAULT_MODEL）与常驻任务（conversation-owned + background: true）
// 并写回状态 doc（workbench.router）。逻辑在 durable-ext/router.ts，此处只接线。
const router = await ensureRouterSession(harness, { model: ROUTER_MODEL, ownerModel: OWNER_MODEL, context, autoStart: true });
console.log(
	`[workbench] router: ${router.reused ? "reusing" : "created"} conversation=${router.conversationId} task=${router.taskId}`,
);

async function listConversations(): Promise<ConversationMeta[]> {
	const index = await harness.snapshot(Index, context);
	return Object.values(index?.conversations ?? {}).sort((a, b) => b.createdAt - a.createdAt);
}

// 全量会话（含程序创建的 router / owner / subagent 子会话）供侧栏分组展示——索引里只有网页「新建」的会话
async function listEveryConversation() {
	const index = await harness.snapshot(Index, context);
	const titles = new Map<ConversationId, string>(
		Object.values(index?.conversations ?? {}).map((meta) => [meta.id, meta.title]),
	);
	return listAllConversations(harness, context, titles);
}

async function createConversation(title: string): Promise<ConversationMeta> {
	const meta = await harness.commit(async (tx) => {
		// 注意：Tx.createConversation 只接 ownership，设模型要用 configure(tx, id, { model })，
		// 否则 agent.model 未写入 → run 以 no_model 静默结束。
		// 网页手建的会话不是 owner：摘除回报写侧 report_to_router 与 router 提交工具 submit_*（design D17；与 router 会话同款，workbench-registry.ts）
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		await configure(tx, conv.id, { model: OWNER_MODEL, extensions: { remove: [OwnerReportExtension, RouterScanSubmitExtension] } });
		const index = await tx.doc(Index);
		const meta = { id: conv.id, title, createdAt: Date.now() };
		index.conversations[String(conv.id)] = meta;
		return meta;
	}, context);
	return meta;
}

async function transcript(id: ConversationId) {
	const conv = await harness.conversation(id, context);
	if (!conv) return null;
	const entries = await conv.entries({}, 1000, undefined, context);
	const live = await harness.snapshot(LiveDoc, id, context);
	return { entries: entries.items, running: live?.run !== undefined, lastSettlement: settlements.get(id) };
}

// 最近一次 submit 的 settle 结果（unanswered 时必须可见：no_model / model_error 等）
const settlements = new Map<number, { status: string; reason?: string; detail?: unknown }>();

// ─── HTTP ───────────────────────────────────────────────────────────────────
// 前端由 Vite 服务（web/，5173 代理 /api 到此），这里只管 API
const frontendHint = `Durable Workbench API。前端：cd web && npm run dev → http://127.0.0.1:5173`;
const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};
const decoder = new TextDecoder("utf-8", { fatal: true });
const body = async (req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> => {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	const raw = Buffer.concat(chunks);
	if (raw.length === 0) return {};
	try {
		return JSON.parse(decoder.decode(raw));
	} catch {
		// 非法 UTF-8（如 Windows GBK 控制台 curl 传来的字节）→ fail-loud，不存乱码
		throw Object.assign(new Error("request body is not valid UTF-8 JSON"), { status: 400 });
	}
};

createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
	const parts = url.pathname.split("/").filter(Boolean);
	try {
		// 问用户通道：GET /api/questions、POST /api/questions/:id/answer（change §2a 任务 2.3）
		if (await handleQuestionRequest(req, res, { harness, context })) return;
		// PR 对账提前唤醒：POST /api/pr-check（批 E §4.4，design D7；实现在新模块，此处只接线）
		if (await handlePrCheckRequest(req, res, { harness, context })) return;
		// autoMerge 开关：POST /api/router/auto-merge（durable-pr-review-gate 任务 5.1，design D6；一行分发）
		if (await handleAutoMergeRequest(req, res, { harness, context })) return;
		// RouterDoc 只读：GET /api/router/doc（fix-router-reconcile-doc-close-gaps §2，design D3；一行分发）
		if (await handleRouterDocRequest(req, res, { harness, context })) return;
		if (req.method === "GET" && url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			return res.end(frontendHint);
		}
		if (req.method === "GET" && url.pathname === "/api/conversations") {
			return json(res, 200, { conversations: await listConversations() });
		}
		// 全量会话（含 router / owner / subagent 子会话）+ 角色 + 运行状态；须排在 /api/conversations/:id 分支之前
		if (req.method === "GET" && url.pathname === "/api/conversations/all") {
			return json(res, 200, { conversations: await listEveryConversation() });
		}
		if (req.method === "POST" && url.pathname === "/api/conversations") {
			const { title } = await body(req);
			return json(res, 200, await createConversation(String(title ?? "新会话")));
		}
		// /api/conversations/:id  → transcript | /send → submit | /abort
		if (parts[0] === "api" && parts[1] === "conversations" && parts[2]) {
			const id = Number(parts[2]) as ConversationId;
			if (req.method === "GET" && parts.length === 3) {
				const t = await transcript(id);
				return t ? json(res, 200, t) : json(res, 404, { error: "not found" });
			}
			const conv = await harness.conversation(id, context);
			if (!conv) return json(res, 404, { error: "not found" });
			if (req.method === "POST" && parts[3] === "send") {
				const { text } = await body(req);
				settlements.delete(id);
				// `/` 开头的输入先经命令模板展开（任务 6.6，design D14 ② (a)）——与程序派单同一展开函数，
				// 保证两入口得到同一文本（spec「网页与程序派单的命令展开一致」）
				const raw = String(text ?? "");
				const expanded = expandCommand(raw, WORKDIR);
				const submission = await conv.submit({ type: "input", content: expanded }, context);
				// 不阻塞 HTTP：后台等 settle，结果记进 settlements 供前端读
				void submission
					.wait(context)
					.then((r) => {
						settlements.set(
							id,
							r.status === "done" ? { status: "done" } : { status: r.status, reason: r.reason, detail: r.detail },
						);
						if (r.status !== "done") console.error("[workbench] unanswered:", r.reason, r.detail);
					})
					.catch((e) => console.error("[workbench] wait failed:", e));
				return json(res, 200, { ok: true, submissionId: submission.id });
			}
			if (req.method === "POST" && parts[3] === "abort") {
				await conv.abort(context);
				return json(res, 200, { ok: true });
			}
		}
		json(res, 404, { error: "not found" });
	} catch (error) {
		console.error("[workbench]", error);
		const status = (error as { status?: number }).status ?? 500;
		json(res, status, { error: String(error) });
	}
}).listen(PORT, "127.0.0.1", () => {
	console.log(`Durable Workbench → http://127.0.0.1:${PORT}   db=${DB}`);
});
