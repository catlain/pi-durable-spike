// 阶段命令测试夹具（change durable-router-owner-worker 测试支撑；2026-12-31 拆分 router-stage-gate.test.ts 时建为单源，
// 供 router-stage-gate.test.ts 与 router-stage-gate-change-name.test.ts 共用）：apply 完成请示样本、临时 cwd 内的
// backlog 条目夹具、阶段命令 faux 路由。裁决应答文本在 ruling-fixtures.ts，临时目录在 temp-dir-testkit.ts。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall, textOf } from "./faux-chat";
import { CLASSIFICATIONS_JSON, type OwnerResponseFactory } from "./owner-harness";
import type { RulingToolArgs } from "./ruling-fixtures";

/** owner 的 stage_done(apply) 请示样本（产物含 change 目录路径 → change 名 = y）。 */
export const APPLY_DONE = {
	status: "stage_done",
	stage: "apply",
	summary: "apply 完成",
	artifacts: ["/w/openspec/changes/y/proposal.md", "/w/openspec/changes/y/src/a.ts"],
};

/** 临时 cwd 内建项目层 backlog 条目（核销断言用；不需 git 仓——归档收口只核销条目不提交）。 */
export function makeBacklogEntry(cwd: string, fileName: string): string {
	const entryDir = join(cwd, ".pi", "backlog");
	mkdirSync(entryDir, { recursive: true });
	const entryPath = join(entryDir, fileName);
	writeFileSync(entryPath, "# 阶段命令夹具条目\n- 状态: open\n", "utf-8");
	return entryPath;
}

/** 阶段命令路由：按 what 分流（「验证（verify）」/「归档（archive）」各给各的裁决）；裁决形态同 makeRoute
 * （对象 = submit_ruling 工具调用，字符串 = 纯文本不提交）；其余同 makeRoute。 */
export function stageRoute(
	ownerResponse: { current: OwnerResponseFactory },
	verify: { current: RulingToolArgs | string },
	archive: { current: RulingToolArgs | string },
): FauxResponseStep {
	return (request) => {
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("收到，继续。");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("轮扫描")) return fauxAssistantMessage(CLASSIFICATIONS_JSON);
		if (text?.includes("【阶段命令")) {
			const step = text?.includes("归档（archive）") ? archive.current : verify.current;
			if (typeof step === "string") return fauxAssistantMessage(step);
			return fauxAssistantMessage([fauxToolCall("submit_ruling", step as never)], { stopReason: "toolUse" });
		}
		if (text?.includes("派单")) return ownerResponse.current(request);
		return fauxAssistantMessage("收到。");
	};
}
