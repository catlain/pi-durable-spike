// durable-ext 公共小函数：pi 工具结果 → durable 结果、cwd 取法
export type PiResult = { content: Array<Record<string, unknown>>; details?: unknown; isError?: boolean };

/** pi SDK 工具结果 → durable 工具结果（content → output） */
export function toDurable(r: PiResult) {
	return { output: r.content as never, details: (r.details ?? {}) as never, ...(r.isError ? { isError: true } : {}) };
}

/** cwd：优先执行环境 cwd（NodeExecutionEnv.cwd），兜底进程 cwd（同 pi 各包的 getCwd 兜底） */
export function cwdOf(api: unknown): string {
	const env = (api as { env?: { cwd?: string } }).env;
	return env?.cwd ?? process.cwd();
}
