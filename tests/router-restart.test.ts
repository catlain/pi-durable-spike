// 场景 1「重启续跑」测试（change durable-router-owner-worker 任务 5.3，批 I）。
// 断言面对齐 spec durable-router-orchestration Scenario「进程重启续跑」：
// workbench 进程关闭后以同一 SQLite storage 重新打开并 resume() → router 任务从最后一次
// checkpoint 续跑，已完成的轮次不重新执行；台账从状态 doc 读回，不产生第二个 owner。
// 盘点结论：场景 1 原仅由 tests/question-channel.test.ts「重启后 open 记录仍可读」覆盖问题 doc
// 持久性，router 任务的 checkpoint 续跑面为缺口，本文件补齐。
// 隔离纪律：临时目录 SQLite + 手动钟（重启需要推钟触发下一轮），绝不触碰 ~/.pi/durable/workbench.sqlite。
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { TaskId } from "@earendil-works/pi-durable";
import { QuestionExtension } from "../durable-ext/question";
import { setDispatchWorktreeBuilder } from "../durable-ext/dispatch-worktree";
import { ensureRouterSession, RouterExtension } from "../durable-ext/router";
import { RouterDoc } from "../durable-ext/router-doc";
import { SubagentExtension } from "../durable-ext/subagent";
import { chatSetup, removeTempDir } from "./support/faux-chat";
import { fakeDispatchWorktreeBuilder } from "./support/worktree-testkit";
import { awaitSleepingRound, context, FAUX_MODEL, nextRound, nowClock, routerRoute } from "./support/router-harness";
import { CLASSIFICATIONS_JSON, transcriptText } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";

/** 队列化 route（faux 直灌形态：sqlite 夹具无 RouterOpened 包装）。 */
function armFaux(faux: ReturnType<typeof fauxProvider>, route: FauxResponseStep, count = 60): void {
	faux.setResponses(Array.from({ length: count }, () => route));
}

// 本文件不经 openRouterHarness（自建 sqlite 夹具）——worktree 建立面须显式注入假实现（批 B 硬约束：
// 任何测试不得对真实仓执行 git fetch / worktree add；dispatch 相位在重启续跑轮会新建分派）。
setDispatchWorktreeBuilder(fakeDispatchWorktreeBuilder());

/** 临时目录 SQLite router harness（手动钟 + resume；registry 由调用方装好扩展）。 */
async function openSqliteRouter(
	directory: string,
	models: ReturnType<typeof chatSetup>["models"],
	registry: ReturnType<typeof chatSetup>["registry"],
) {
	const storage = await openNodeSqliteStorage(join(directory, "session.sqlite"));
	const harness = await Harness.open(storage, { models, registry, now: nowClock }, context);
	const session = await ensureRouterSession(harness, { model: FAUX_MODEL, context, autoStart: true });
	// resume 前注入首轮提交（6.18 design D17：结论经 doc.scanSubmission，不经回答文本）
	await harness.commit(async (tx) => {
		(await tx.doc(RouterDoc)).scanSubmission = firstRoundSubmission();
	}, context);
	harness.resume();
	return { storage, harness, conversationId: session.conversationId, taskId: session.taskId };
}

/** 任务 sleeping checkpoint 的 round（awaitSleepingRound 同款收窄形态，取值而非等待）。 */
async function sleepingRound(harness: Harness, taskId: TaskId): Promise<number | undefined> {
	const task = await harness.getTask(taskId, context);
	if (task?.state.status !== "sleeping") return undefined;
	const checkpoint = task.state.checkpoint;
	return typeof checkpoint === "object" && checkpoint !== null && !Array.isArray(checkpoint)
		? (checkpoint as { round: number }).round
		: undefined;
}

describe("场景 1 重启续跑（durable-router-orchestration「进程重启续跑」）", () => {
	it("同 SQLite storage 重开 resume：任务从 checkpoint 续跑、已完成轮次不重新执行、台账从状态 doc 读回", async () => {
		const directory = await mkdtemp(join(tmpdir(), "pi-durable-spike-test-"));
		try {
			// 第一段：派单轮（与 dispatchOnce 同形态）
			const setup1 = chatSetup();
			setup1.registry.install(RouterExtension);
			setup1.registry.install(SubagentExtension);
			setup1.registry.install(QuestionExtension);
			const first = await openSqliteRouter(directory, setup1.models, setup1.registry);
			armFaux(setup1.faux, routerRoute(CLASSIFICATIONS_JSON));
			await awaitSleepingRound(first.harness, first.taskId, 2);
			const doc1 = await first.harness.snapshot(RouterDoc, context);
			const ownerId = doc1?.dispatches["c.md"]?.ownerConversationId;
			expect(ownerId).toBeDefined();
			await first.harness.close(context);

			// 第二段：同 SQLite storage 重开（registry 重装同款扩展、手动钟继续）
			const setup2 = chatSetup();
			setup2.registry.install(RouterExtension);
			setup2.registry.install(SubagentExtension);
			setup2.registry.install(QuestionExtension);
			const second = await openSqliteRouter(directory, setup2.models, setup2.registry);
			try {
				// 启动期复用：任务仍 live（checkpoint 保留为 sleeping round=2，未重置）
				const reopenedTask = await second.harness.getTask(second.taskId, context);
				expect(reopenedTask?.state.status).toBe("sleeping");
				expect(await sleepingRound(second.harness, second.taskId)).toBe(2);
				// 已完成的第 1 轮不重新执行：「第 1 轮扫描」输入在 transcript 恰一条
				const resumeText = await transcriptText(second.harness, second.conversationId);
				expect(resumeText.split("【第 1 轮扫描】").length - 1).toBe(1);

				// 续跑：推钟触发第 2 轮（重开后 faux 队列重灌）
				armFaux(setup2.faux, routerRoute(CLASSIFICATIONS_JSON));
				await nextRound(second.harness, second.taskId);
				await awaitSleepingRound(second.harness, second.taskId, 3);

				const doc2 = await second.harness.snapshot(RouterDoc, context);
				// 台账从状态 doc 读回：单 owner、会话 id 不变（不建第二个 owner）
				expect(Object.keys(doc2?.dispatches ?? {})).toEqual(["c.md"]);
				expect(doc2?.dispatches["c.md"]?.ownerConversationId).toBe(ownerId);
				// 第 3 轮无重投（requestId 去重边界=同一轮：round 3 ≠ 派单轮 1，不补投）
				const reDispatch = await second.storage.submissionByRequest(ownerId!, "router:dispatch:c.md:3", context);
				expect(reDispatch).toBeUndefined();
			} finally {
				await second.harness.close(context);
			}
		} finally {
			await removeTempDir(directory);
		}
	}, 20000);
});
