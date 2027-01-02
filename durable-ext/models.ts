// 会话模型常量（router 与 owner 分角色配置）。
// 2027-01-02 用户裁决（飞书）：Router → GLM 5.4（调度 / 审查面，要强）；owner（Worker）→ GLM 5.3 Flash（执行面，要省）。
// 此前三层会话统一一个 DEFAULT_MODEL（change durable-router-owner-worker design D9），本次按角色拆开——
// D9 的「统一」只剩 RouterDoc.model 一处事实源的形态——本次按角色拆开：ROUTER_MODEL 写入 RouterDoc.model
// （router 会话 + Router 派的审查子代理读它），OWNER_MODEL 写入 RouterDoc.ownerModel（owner 派单读它，缺省回落
// model 保测试夹具与老 doc 兼容），网页手建会话直接用 OWNER_MODEL。provider 为 pi 内置 zai-coding-cn（models.generated.js），凭据走
// workbench.ts 的 auth.json 复用段，与 deepseek 同一通道。
// 并行约束（用户 2027-01-02 裁决）：GLM 在 desktop 机器上最多 5 路并发、他机留 1 路 → 本机 3 路是极限。
// durable subagent 为同步派发（父派子后父等），同一链路仅 1 个活跃请求，并发上限 = Router 1 + 在途 owner
// ≤ MAX_ACTIVE_DISPATCHES（2）= 3——WIP=2 是硬上限，SHALL NOT 调大（调大即超 3 路撞 GLM 限流）。
import type { ModelRef } from "@earendil-works/pi-durable";

export const ROUTER_MODEL: ModelRef = { provider: "zai-coding-cn", modelId: "glm-5.4" };
export const OWNER_MODEL: ModelRef = { provider: "zai-coding-cn", modelId: "glm-5.3-flash" };
