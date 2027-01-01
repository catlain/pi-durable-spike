// 最小 stdio MCP 客户端：只接 code-graph（JSON-RPC 换行分帧）
// 把 MCP 的 tools/list 注册为 durable 工具（命名同 pi：mcp__code_graph__<name>）
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";

/**
 * code-graph MCP 二进制部署位的纯派生（design D2）：`code-graph-mcp-fork.exe` 是部署在用户缓存目录的构建产物，
 * 不在簇内，故不走 `CLUSTER_ROOT` 推导。环境变量 `CODE_GRAPH_MCP_BIN` 优先（换机器 / 自定义部署位 / 测试注入的
 * 逃生口），未设（含空串）时回退 `~/.cache/code-graph/bin/`。零 IO、可传参，供模块常量与测试共用。
 */
export function resolveCodeGraphBin(env: NodeJS.ProcessEnv, home: string): string {
	return env.CODE_GRAPH_MCP_BIN || join(home, ".cache", "code-graph", "bin", "code-graph-mcp-fork.exe");
}

export const CODE_GRAPH_BIN = resolveCodeGraphBin(process.env, homedir());

export class StdioMcp {
	private child: ChildProcess;
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private buffer = "";

	constructor(command: string, args: string[]) {
		this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (chunk: string) => {
			this.buffer += chunk;
			let idx: number;
			while ((idx = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, idx).trim();
				this.buffer = this.buffer.slice(idx + 1);
				if (line) this.onLine(line);
			}
		});
		this.child.stderr?.setEncoding("utf8");
		this.child.stderr?.on("data", (d: string) => process.stderr.write(`[codegraph-mcp] ${d}`));
	}

	private onLine(line: string): void {
		let msg: { id?: number; result?: unknown; error?: { message?: string } };
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}
		if (msg.id !== undefined && this.pending.has(msg.id)) {
			const p = this.pending.get(msg.id)!;
			this.pending.delete(msg.id);
			if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
			else p.resolve(msg.result);
		}
	}

	request(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
	}

	notify(method: string, params: unknown): void {
		this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
	}

	close(): void {
		this.child.kill();
	}
}

export type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };

export async function codeGraphExtension(): Promise<{ extension: ReturnType<typeof defineExtension>; close: () => void; tools: string[] }> {
	const client = new StdioMcp(CODE_GRAPH_BIN, ["serve"]);
	await client.request("initialize", {
		protocolVersion: "2024-11-05",
		capabilities: {},
		clientInfo: { name: "durable-workbench", version: "0.1.0" },
	});
	client.notify("notifications/initialized", {});
	const listed = (await client.request("tools/list", {})) as { tools?: McpTool[] };
	const tools = listed.tools ?? [];

	const extension = defineExtension({
		name: "code-graph-mcp",
		tools: tools.map((t) =>
			defineTool({
				name: `mcp__code_graph__${t.name}`,
				description: t.description ?? t.name,
				parameters: (t.inputSchema ?? { type: "object", properties: {} }) as never,
				async execute(args) {
					const res = (await client.request("tools/call", { name: t.name, arguments: args })) as {
						content?: Array<Record<string, unknown>>;
						isError?: boolean;
					};
					return {
						output: (res.content ?? []) as never,
						details: {} as never,
						...(res.isError ? { isError: true } : {}),
					};
				},
			}),
		),
	});
	return { extension, close: () => client.close(), tools: tools.map((t) => t.name) };
}
