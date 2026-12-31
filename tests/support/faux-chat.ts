/**
 * pi-durable-spike 测试基建 — faux provider 最小夹具。
 * 写法对齐官方 durable 检出（1.12.0，只读参考）：
 * - test/chat-support.ts：chatSetup（faux + models + registry 一套）与 waitFor 轮询；
 * - test/examples/22-subagent-background.ts：临时目录 openNodeSqliteStorage + Harness.open + faux 路由；
 * - test/examples/43-subagent-waits.ts：MemoryStorage + setResponses 脚本化应答。
 * 约束：storage 一律临时目录 SQLite 或 MemoryStorage，绝不触碰 ~/.pi/durable/workbench.sqlite。
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	Harness,
	MemoryStorage,
	type Conversation,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall };
export { BACKGROUND_CONTEXT };

const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;
const context = BACKGROUND_CONTEXT;

/** faux + models + registry 一套（chat-support.ts chatSetup 同构的最小形态）。 */
export function chatSetup() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	return { faux, models, registry };
}

export type ChatSetup = ReturnType<typeof chatSetup>;

export type OpenedHarness = {
	readonly faux: ChatSetup["faux"];
	readonly models: ChatSetup["models"];
	readonly registry: ChatSetup["registry"];
	readonly harness: Harness;
	readonly root: Conversation;
	/** 仅 SQLite 形态有值：mkdtemp 出来的临时目录，收尾 rm。 */
	readonly directory?: string;
};

/** 临时目录 SQLite harness（例 22 形态）。 */
export async function openSqliteHarness(setup: ChatSetup = chatSetup()): Promise<OpenedHarness> {
	const directory = await mkdtemp(join(tmpdir(), "pi-durable-spike-test-"));
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models: setup.models, registry: setup.registry },
		context,
	);
	const root = await harness.root(context, { agent: { model: FAUX_MODEL } });
	return { ...setup, harness, root, directory };
}

/** MemoryStorage harness（例 43 形态）。 */
export async function openMemoryHarness(setup: ChatSetup = chatSetup()): Promise<OpenedHarness> {
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: setup.models, registry: setup.registry },
		context,
	);
	const root = await harness.root(context, { agent: { model: FAUX_MODEL } });
	return { ...setup, harness, root };
}

/**
 * 测试收尾统一清理临时目录：先带重试删，仍失败则告警但不抛。
 * 背景：Windows 杀软（Kaspersky）对 SQLite `-shm` 的删除做延迟删除（墓碑 5–200ms），
 * `rmdir` 撞上墓碑报 ENOTEMPTY（判例：记忆 kaspersky-deferred-delete--pitfall-延迟删除）。
 * 残留条目名形如 `XXX-SHM.tmp`（原名大写 + .tmp）即杀软墓碑签名；
 * 测试信号只反映产品行为，清理失败不让用例变红，只告警留痕供日后定性。
 */
export async function removeTempDir(directory: string): Promise<void> {
	try {
		await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	} catch (error) {
		let leftovers: string[] = [];
		try {
			leftovers = await readdir(directory);
		} catch {
			// 目录已消失（重试窗口内被第三方删净），无残留可列
		}
		console.warn(
			`[faux-chat] 临时目录清理失败（疑似杀软延迟删除墓碑）: ${directory}; 残留: ${leftovers.length > 0 ? leftovers.join(", ") : "(无法枚举)"}; 原始错误: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** 关 harness 并清理临时目录（SQLite 形态必传 directory）。 */
export async function closeHarness(harness: Harness, directory?: string): Promise<void> {
	await harness.close(context);
	if (directory !== undefined) {
		await removeTempDir(directory);
	}
}

/** 轮询直到 check 为真（chat-support.ts waitFor 形态）。 */
export async function waitFor(
	check: () => boolean | Promise<boolean>,
	timeoutMs = 5000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Condition was not reached");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** 消息首个文本片段的文本（chat-support.ts textOf 形态）。 */
export function textOf(message: { role: string; content: unknown } | undefined): string | undefined {
	if (message === undefined || message.role === "system") return undefined;
	if (typeof message.content === "string") return message.content;
	const parts = message.content as readonly { type: string; text?: string }[];
	const text = parts.find((part) => part.type === "text");
	return text?.type === "text" ? text.text : undefined;
}

/** 读取会话全部条目（旧→新），返回每条首个消息。 */
export async function allMessages(conversation: Conversation) {
	const page = await conversation.entries({}, 1000, undefined, context);
	return [...page.items].reverse().map((entry) => entry.model?.[0]);
}
