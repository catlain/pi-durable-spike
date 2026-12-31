// subagent 工具测试夹具（change durable-router-owner-worker 任务 6.7；从 subagent.test.ts 拆出，
// shepherd 300 行阈值）。形态对齐 support/faux-chat.ts（chatSetup / closeHarness）与
// support/owner-harness.ts（route 按消息内容分流）：
// - openSubagentHarness：ownerless 工作会话 + configure model + cwd 指向临时目录（漏 configure model
//   则 run 以 no_model 静默结束，workbench.ts createConversation 同款）；
// - writeAgentDef：agent 定义写 <tmp>/.pi/agents/（三级搜索第一级命中，不写 ~/.pi/agent/agents/ 只读区）；
// - subagentRoute：父会话请求（含「请派发」）→ subagent 工具调用；子会话请求（任务书）→ workerAnswer
//   （可为异步 factory 制造应答延迟，供超时用例）；工具结果 → 确认文本。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, textOf } from "./faux-chat";
import {
	configure,
	createRegistry,
	Harness,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
	type ConversationId,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { SubagentExtension } from "../../durable-ext/subagent";

export const context = BACKGROUND_CONTEXT;
export const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

export const TEST_AGENT_BODY = "你是 test-writer：只做草稿撰写，不执行其他动作。";
export const TEST_AGENT_DEF = `---
name: test-writer
description: 测试用草稿壳
tools: read, grep
---

${TEST_AGENT_BODY}`;
export const PLAIN_AGENT_DEF = `你是 plain-agent：无 frontmatter 的最小定义，默认工具面。`;

export type SubagentHarness = {
	readonly faux: ReturnType<typeof fauxProvider>;
	readonly harness: Harness;
	readonly conversationId: ConversationId;
	readonly directory: string;
	close(): Promise<void>;
};

/** agent 定义写入临时目录的项目级搜索位（<tmp>/.pi/agents/<name>.md；三级搜索第一级，first-found-wins）。 */
export async function writeAgentDef(directory: string, name: string, content: string): Promise<void> {
	const agentsDir = join(directory, ".pi", "agents");
	await mkdir(agentsDir, { recursive: true });
	await writeFile(join(agentsDir, `${name}.md`), content, "utf-8");
}

/** 临时目录 + faux models + registry（install SubagentExtension）+ 工作会话（configure model + cwd）。 */
async function openBase(withSqlite: boolean): Promise<SubagentHarness> {
	const directory = await mkdtemp(join(tmpdir(), "pi-durable-spike-subagent-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(SubagentExtension);
	// 基础工具面（真实 workbench 同款）：agent 定义 tools 白名单（read/grep 等）从父会话 resolved tools 过滤，
	// 夹具不装则白名单一个都匹配不上（工具报「匹配不上」错误文本）
	registry.install(CodingTools);
	const harness = await Harness.open(
		withSqlite
			? await openNodeSqliteStorage(join(directory, "session.sqlite"))
			: new MemoryStorage(),
		{ models, registry },
		context,
	);
	await harness.root(context, { agent: { model: FAUX_MODEL } });
	const conversationId = await harness.commit(async (tx) => {
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		await configure(tx, conv.id, { model: FAUX_MODEL, cwd: directory });
		return conv.id;
	}, context);
	return {
		faux,
		harness,
		conversationId,
		directory,
		close: async () => {
			await harness.close(context);
			// SQLite 形态不删目录：重启续跑用例需同 storage 文件重开（收尾由用例 finally 的 closeHarness 清理）
			if (!withSqlite) {
				await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
			}
		},
	};
}

/** MemoryStorage 形态（常规用例；收尾连带清理临时目录）。 */
export function openSubagentHarness(): Promise<SubagentHarness> {
	return openBase(false);
}

/** SQLite 形态（崩溃重启用例；close 不删目录，供第二段同 storage 重开，收尾由用例负责）。 */
export function openSubagentHarnessSqlite(): Promise<SubagentHarness> {
	return openBase(true);
}

/**
 * 路由：父会话请求（含「请派发」）→ subagent 工具调用；其余非工具结果请求（子会话任务书）→
 * workerAnswer；工具结果 →「收到，继续。」让 run 收口。faux 函数 step 每次请求都调用。
 */
export function subagentRoute(
	dispatchArgs: { name: string; task: string; timeoutMs?: number },
	workerAnswer: AssistantMessage | Promise<AssistantMessage>,
): FauxResponseStep {
	return (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("请派发")) {
			return fauxAssistantMessage([fauxToolCall("subagent", dispatchArgs as never)], { stopReason: "toolUse" });
		}
		return workerAnswer;
	};
}

/** 会话 transcript 全文（旧→新拼接每条首消息文本；toolResult 等非文本条目跳过——owner-harness 同款防御）。 */
export async function transcriptText(harness: Harness, conversationId: ConversationId): Promise<string> {
	const conv = await harness.conversation(conversationId, context);
	const page = await conv!.entries({}, 1000, undefined, context);
	return page.items
		.map((entry) => {
			// model 是消息数组，首元素才是消息（owner-harness 同款形态）
			const content = (entry as { model?: readonly { content?: unknown }[] }).model?.[0]?.content;
			if (typeof content === "string") return content;
			if (Array.isArray(content)) {
				return (content as { type?: string; text?: string }[])
					.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
					.join("");
			}
			return "";
		})
		.filter((text) => text !== "")
		.join("\n");
}

/** 全部会话 id（读式 commit 走 tx.scanConversations——Harness 层无列举方法）。 */
export async function listConversationIds(harness: Harness): Promise<ConversationId[]> {
	return harness.commit(async (tx) => {
		const page = await tx.scanConversations({}, 50);
		return page.items.map((record) => record.id);
	}, context);
}

/** 取父会话之外的那个 conversation id（即 subagent 子会话；排除 root 与父会话，断言前置）。 */
export async function childRecordOf(harness: Harness, parentId: ConversationId): Promise<ConversationId> {
	const others = (await listConversationIds(harness)).filter((id) => id !== parentId && id !== ROOT_CONVERSATION_ID);
	expect(others).toHaveLength(1);
	return others[0]!;
}

/**
 * faux 响应注册（armRoute 同款）：setResponses 是顺序消费队列——每个请求消费一个 step，
 * 函数 step 每次被调用产生新应答；队列耗尽即 model_error（No more faux responses queued）。
 * 默认填 60 个，覆盖父两轮 + 子会话多轮。
 */
export function armSubagentRoute(
	faux: ReturnType<typeof fauxProvider>,
	route: FauxResponseStep,
	count = 60,
): void {
	faux.setResponses(Array.from({ length: count }, () => route));
}

/**
 * 第二段重启夹具（SQLite 同 storage 重开 + resume；models/registry 重建，router-restart.test.ts 同款）。
 * park 的调用重启不重跑工具代码——工具从 park 直接醒来续等子会话结算。
 */
export async function openRestartedHarness(storageFile: string): Promise<{
	readonly faux: ReturnType<typeof fauxProvider>;
	readonly harness: Harness;
	close(): Promise<void>;
}> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(SubagentExtension);
	const harness = await Harness.open(
		await openNodeSqliteStorage(storageFile),
		{ models, registry },
		context,
	);
	harness.resume();
	return {
		faux,
		harness,
		close: () => harness.close(context),
	};
}
