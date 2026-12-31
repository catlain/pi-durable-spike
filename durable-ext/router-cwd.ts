// router 会话 agent cwd 的切换与校回（change durable-router-pr-gate 批 D §3.6，design D4）。
// 背景：阶段命令（/opsx-review / /opsx-verify，router:stage 提交）要在该分派的检出根运行（owner 的产物在
// 检出根里，router 在簇根读不到）——提交前把 router 会话 agent cwd configure 到该分派检出簇根
//（dispatchClusterRoot，任务 2.3 派生的路径派生面），该轮 run 结算后校回扫描根。
// 崩溃兜底（design D4 / Risks 末条）：上一轮中途崩溃可能把 router cwd 留在检出根——gate 相位开头与入睡前
// 各校一次（无条件幂等 configure，不必先读当前值）。configure 的 cwd 写进 pi.agent doc，env 按 cwd 建执行
// 环境（workbench.ts 任务 2.4），subagent 子会话 agent 同父继承（既有口径，无需处理）。
// 「校回 CLUSTER_ROOT」的口径：doc.cwd ?? DEFAULT_ROUTER_CWD（扫描根，缺省 = 簇根 = CLUSTER_ROOT 同值——
// 跟随扫描根配置，测试注入临时 cwd 即得临时校回目标，不硬编码真实簇根路径）。
import type { Context } from "@earendil-works/chord/context";
import { configure, type ConversationId } from "@earendil-works/pi-durable";
import { dispatchIdOf } from "./dispatch-worktree.ts";
import { dispatchClusterRoot } from "./paths.ts";
import type { LoopRuntime } from "./router-dispatch.ts";
import { DEFAULT_ROUTER_CWD, RouterDoc } from "./router-doc.ts";

/**
 * 该分派的阶段命令运行目录（design D4：review / verify 用工作检出簇根）。检出由派单时建（批 B）；
 * 极端态（建失败 / 测试夹具）下路径不存在——命令展开读不到项目级模板属降级（全局模板照载），不报错。
 */
export function stageCommandCwd(file: string): string {
	return dispatchClusterRoot(dispatchIdOf(file));
}

/** 无条件幂等 configure router 会话 agent cwd（durable per-conversation agent 能力；configure 即写，不读旧值）。 */
export async function configureRouterCwd(
	runtime: LoopRuntime,
	conversationId: ConversationId,
	cwd: string,
	ctx: Context,
): Promise<void> {
	await runtime.commit(
		async (tx) => {
			await configure(tx, conversationId, { cwd });
			return undefined;
		},
		ctx,
	);
}

/**
 * 校回扫描根（doc.cwd ?? DEFAULT_ROUTER_CWD，生产 = CLUSTER_ROOT 口径）：gate 相位开头 / 阶段命令 run 结算后 /
 * 入睡前共用（§3.6 幂等对账）。doc 再 snapshot 一次（调用方传入的 doc 是旧快照，configure 前取现值）。
 */
export async function realignRouterCwd(
	runtime: LoopRuntime,
	conversationId: ConversationId,
	ctx: Context,
): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	await configureRouterCwd(runtime, conversationId, doc?.cwd ?? DEFAULT_ROUTER_CWD, ctx);
}
