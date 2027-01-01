// PR 正文与标题组装（change durable-router-pr-gate 任务 3.2，design D6；纯函数零 IO——gh 执行面与流程在
// router-pr.ts，shepherd 行数阈值拆出）。
// 口径：标题 = 提交说明首行（gh pr create --title）；正文（UTF-8 中文）含条目名 / 分诊 route /
// change 名（如有）/ 提交说明全文 / 同条目兄弟 PR 链接（互引回填阶段传入全部链接，创建阶段为空）/
// 合并后 curl 提前唤醒提示（POST {WORKBENCH_HTTP_ORIGIN}/api/pr-check——workbench 端点，端点单源
// paths.ts 批 K 任务 10.2 ③；给审查会话的操作提示，不是催审，design D8）。

import { WORKBENCH_HTTP_ORIGIN } from "./paths.ts";

/** 提交说明首行（PR 标题；空 message 返回空串）。 */
export function firstLineOf(message: string): string {
	return message.split("\n")[0] ?? "";
}

export type PrBodyInput = {
	/** 挂账条目名（backlog 文件名）。 */
	readonly entryName: string;
	/** 分诊 route（quick_fix / change；无则不写该行）。 */
	readonly route?: string;
	/** change 名（route = change 时有；无则不写该行）。 */
	readonly changeName?: string;
	/** 提交说明全文（-F 的 message 原文）。 */
	readonly message: string;
	/** 同条目兄弟 PR 的 markdown 链接行（互引回填阶段传全部；创建阶段为空 → 写「仅此一张」）。 */
	readonly siblingLinks?: readonly string[];
};

/** PR 正文（markdown；经临时文件 --body-file 传给 gh，避免命令行引号与编码问题）。 */
export function buildPrBody(input: PrBodyInput): string {
	const lines: string[] = [
		"## 条目",
		"",
		`- 条目：\`${input.entryName}\``,
		...(input.route !== undefined ? [`- 分诊 route：${input.route}`] : []),
		...(input.changeName !== undefined ? [`- change：${input.changeName}`] : []),
		"",
		"## 提交说明",
		"",
		input.message.trim(),
		"",
		"## 同条目的兄弟 PR",
		"",
	];
	if (input.siblingLinks !== undefined && input.siblingLinks.length > 0) {
		lines.push(...input.siblingLinks.map((link) => `- ${link}`));
	} else {
		lines.push("本条目仅此一张 PR。");
	}
	lines.push(
		"",
		`> 合并后请执行 \`curl -X POST ${WORKBENCH_HTTP_ORIGIN}/api/pr-check\` 提前唤醒对账（否则最长 30 分钟后自动对账）。`,
		"> 若本 PR 显示 CONFLICTING，请审查会话 rebase 到 base 分支最新提交解冲突后 force-with-lease push；Router 不处理冲突（不 rebase、不打回）。",
		"",
	);
	return lines.join("\n");
}

/** PR 编号从 gh 返回的 URL 尾段解析（https://…/pull/123 → 123；无编号形态返回 undefined）。 */
export function prNumberFromUrl(url: string): number | undefined {
	const match = /\/pull\/(\d+)$/.exec(url.trim());
	return match !== null ? Number(match[1]) : undefined;
}
