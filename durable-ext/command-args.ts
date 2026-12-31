// 命令参数解析与占位符替换（change durable-router-owner-worker 任务 6.6，design D14 ②）
// 语义逐条照搬 pi 1.12.0 dist（@earendil-works/pi-coding-agent/dist/core/prompt-templates.js），
// 漂移由 tests/expand-command.test.ts 契约测试兜底（对该 dist 同名函数逐字对照）。
// 展开语义（pi docs/prompt-templates.md）：
//   $1 $2 … 位置参数；$@ / $ARGUMENTS 全部参数空格连接；${1:-default} / ${@:-default} 缺省值；
//   ${@:N} / ${@:N:L} bash 式切片；参数解析 bash 风格引号（词中撇号不开启引号、
//   未闭合引号保留为文本、引号内反斜杠+同引号字符转义）。
//   参数/默认值中含 $1 / $@ / $ARGUMENTS 不递归替换（只替换模板字符串本身）。

/**
 * bash 风格命令参数解析（照搬 pi parseCommandArgs）：
 * - 引号只在参数开头才开启引号（`doesn't` 的撇号保持字面）
 * - 引号内反斜杠+同引号字符保留为字面引号（`"say \"hi\""` → `say "hi"`）
 * - 未闭合引号：引号字符与余文按字面重新解析
 */
export function parseCommandArgs(argsString: string): string[] {
	const args: string[] = [];
	let current = "";
	let hasToken = false;
	let inQuote: string | null = null;
	let quoteStart = 0;
	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];
		if (inQuote) {
			if (char === "\\" && argsString[i + 1] === inQuote) {
				current += inQuote;
				i++;
			} else if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if ((char === '"' || char === "'") && !hasToken) {
			inQuote = char;
			quoteStart = i;
			hasToken = true;
		} else if (/\s/.test(char)) {
			if (hasToken) {
				args.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += char;
			hasToken = true;
		}
		if (inQuote && i === argsString.length - 1) {
			inQuote = null;
			current = argsString[quoteStart];
			i = quoteStart;
		}
	}
	if (hasToken) {
		args.push(current);
	}
	return args;
}

/**
 * 模板正文占位符替换（照搬 pi substituteArgs 的正则与分支）：
 * ${N:-default} / ${@:-default} / ${ARGUMENTS:-default}（值缺失或空串时取 default）
 * ${@:N} / ${@:N:L}（1 起始位置切片，N 按 bash 惯例 0 视作 1）
 * $1…$9 缺位替换为空串；$@ / $ARGUMENTS 全参空格连接。
 */
export function substituteArgs(content: string, args: string[]): string {
	const allArgs = args.join(" ");
	return content.replace(
		/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
		(_match, defaultTarget: string, defaultValue: string, sliceStart: string, sliceLength: string, simple: string) => {
			if (defaultTarget) {
				const value =
					defaultTarget === "@" || defaultTarget === "ARGUMENTS"
						? allArgs
						: args[Number.parseInt(defaultTarget, 10) - 1];
				return value ? value : defaultValue;
			}
			if (sliceStart) {
				let start = Number.parseInt(sliceStart, 10) - 1;
				if (start < 0) start = 0;
				if (sliceLength) {
					const length = Number.parseInt(sliceLength, 10);
					return args.slice(start, start + length).join(" ");
				}
				return args.slice(start).join(" ");
			}
			if (simple === "ARGUMENTS" || simple === "@") {
				return allArgs;
			}
			const index = Number.parseInt(simple, 10) - 1;
			return args[index] ?? "";
		},
	);
}
