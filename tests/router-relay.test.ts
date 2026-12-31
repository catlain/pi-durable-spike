// router 问用户挂起与答复转交测试（change durable-router-owner-worker §3b-2 任务 3.5 / 3.10，批 G）。
// 断言面对齐 specs/durable-router-orchestration「判断不了或与既往决策冲突时问用户，答复到达后通知 owner」：
// - 「四原则判不了则提问并挂起」：owner 请示 → router 裁决 ask_user → 分派转 needs_user + 同 commit 落盘问题
//   （等待方 = router 常驻任务）+ 记待答映射 questionId + 裁决轨迹；sleeping signals 含该问题的 Answer.key；
//   裁决缺 question 字段时问题文案由请示描述兜底构造；
// - 「答复到达转交 owner」：signal 投递 + doc 置 answered 后，提前唤醒的 gate 轮转把答复（连同 router 的问题与
//   背景）转交 owner（requestId `router:relay:<questionId>`，同问题只转交一次）、分派回 dispatched；
// - 「超时未答不擅自决策」：open 问题过 until → 对账置 expired，分派保持 needs_user，owner 无自拟指令；
// - 「问题跨扫描周期仍可答」：router 的 sleeping 窗口是下一轮扫描时刻，durable 到点唤醒会让未等到值的信号键
//   过期——所以每次入睡换新代数的答复键（不复用过期键），HTTP 端点按 router 当前代数投递；答复到达即转交。
// 隔离纪律：MemoryStorage + 手动钟；请示经 owner 的 report_to_router 真实写侧（两步法 requestOnce，夹具注释）。
import { describe, expect, it } from "vitest";
import { Answer, QuestionsDoc, markAnswered } from "../durable-ext/question-store";
import { wakeKey } from "../durable-ext/router-doc";
import { requestOnce, transcriptText } from "./support/owner-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";
import { startQuestionServer } from "./support/question-harness";
import {
	advanceClock,
	awaitSleeping,
	awaitSleepingRound,
	context,
	dispatchOf,
	nextRound,
	nowClock,
	openRouterHarness,
	rulingAskUser,
	rulingAskUserNoQuestion,
} from "./support/router-harness";

const ASK_USER = { current: rulingAskUser(1) };
/** owner 判不了的请示（走 router 裁决 ask_user 路径）。 */
const NEEDS_USER = { status: "needs_user", summary: "取舍涉及既有决策", question: "review 环节由谁发起？" };

async function questionOf(opened: Awaited<ReturnType<typeof openRouterHarness>>, questionId: string) {
	return (await opened.harness.snapshot(QuestionsDoc, context))?.questions[questionId];
}

describe("router 问用户挂起与答复转交（durable-router-orchestration §3.5）", () => {
	it("裁决 ask_user：分派转 needs_user + 同 commit 落盘问题（等待方=router 常驻任务）+ 记待答映射与裁决轨迹；sleeping signals 含答复 key", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const { record, after } = await requestOnce(opened, NEEDS_USER, ASK_USER);
		expect(record).toMatchObject({
			status: "needs_user",
			reportSeq: 1,
			gateAttemptedSeq: 1,
			note: "与 ADR-0082 的表述冲突，四大原则判不了。",
		});
		// 处置完成清空待处置裁决（design D17）；问题文案在 question 记录里（下方断言）
		expect(record?.ruling).toBeUndefined();
		const questionId = record?.questionId;
		const question = await questionOf(opened, questionId!);
		// 问题文案 = router 裁决的 question（含背景与候选方向）；上下文记裁决轮次与理由；等待方 = router 常驻任务
		expect(question).toMatchObject({
			status: "open",
			taskId: opened.taskId,
			question: "条目 c.md：review 环节由谁发起？候选 A：router 放行后由 owner 派 worker；候选 B：等用户手工发起。",
			context: "router 第 2 轮阶段裁决（条目 c.md，请示 #1）：与 ADR-0082 的表述冲突，四大原则判不了。",
		});
		expect(question?.until).toBeGreaterThan(question?.askedAt ?? 0);
		// 任务级 sleeping 承接等待：signals 含该问题的 Answer.key（带本次 sleeping 的轮次代数；答复 signal 提前唤醒）
		expect(after.signals).toContainEqual({ signal: "workbench.answer", key: wakeKey(question!.key, 3) });
		// ask_user 不投 owner（走问用户通道，答复到达后转交）
		expect(await opened.storage.submissionByRequest(record!.ownerConversationId, "router:ruling:c.md:1", context)).toBeUndefined();
		await opened.harness.close(context);
	});

	it("ask_user 裁决缺 question：submit_ruling 工具拒绝（question 缺失错误）、问题不落盘、相位留痕不投 owner", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(opened, NEEDS_USER, { current: rulingAskUserNoQuestion(1) });
		// 工具校验拒绝 → doc 无 ruling → 相位留痕：分派保持 awaiting_gate、无问题落盘（design D17：
		// ask_user 必填 question 由出口把关，兜底文案路径随解析器退役不再可达）
		expect(record).toMatchObject({ status: "awaiting_gate", reportSeq: 1, gateAttemptedSeq: 1 });
		expect(record?.ruling).toBeUndefined();
		expect(record?.questionId).toBeUndefined();
		const questionIds = Object.keys((await opened.harness.snapshot(QuestionsDoc, context))?.questions ?? {});
		expect(questionIds).toHaveLength(0);
		await opened.harness.close(context);
	});

	it("答复到达转交 owner：doc 置 answered + signal 投递 → 提前唤醒的 gate 轮转转交（requestId router:relay:<questionId>，含问题 / 背景 / 答复）、分派回 dispatched；同问题只转交一次", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(opened, NEEDS_USER, ASK_USER);
		const questionId = record?.questionId!;
		const question = await questionOf(opened, questionId);
		const ownerId = record!.ownerConversationId;

		// 用户经 HTTP 端点答复（delivered 分支的双写形态：doc 置 answered + signal 投递 memo；
		// 顺序先 doc 后 signal，避免 signal 提前唤醒先于 doc 写入的竞态窗口——对账以 doc 为事实源）
		await markAnswered(opened.harness, questionId, { answer: "选方向 A，先做最小修复。", answeredAt: Date.now() }, context);
		const delivered = await opened.harness.signal(
			opened.taskId,
			Answer,
			wakeKey(question!.key, 3),
			{ answer: "选方向 A，先做最小修复。" },
			context,
		);
		expect(delivered).toBe("delivered");

		// 答复 signal 提前唤醒 → 第 3 轮 gate 对账转交 → 第 4 轮 sleeping
		await awaitSleepingRound(opened.harness, opened.taskId, 4);
		expect((await dispatchOf(opened, "c.md"))?.status).toBe("dispatched");
		// requestId `router:relay:<questionId>` 落库（design D8；不带轮次——同问题只转交一次）
		expect(await opened.storage.submissionByRequest(ownerId, `router:relay:${questionId}`, context)).toBeDefined();
		const ownerText = await transcriptText(opened.harness, ownerId);
		expect(ownerText).toContain("【用户答复转交 · 第 3 轮】");
		expect(ownerText).toContain(`问题：${question!.question}`);
		expect(ownerText).toContain(`背景：${question!.context}`);
		expect(ownerText).toContain("答复：选方向 A，先做最小修复。");
		// 问题记录保持 answered（不被翻回）
		expect((await questionOf(opened, questionId))?.status).toBe("answered");
		// 同一问题只转交一次：再过一个周期不重投
		await nextRound(opened.harness, opened.taskId);
		await awaitSleepingRound(opened.harness, opened.taskId, 5);
		const ownerTextAfter = await transcriptText(opened.harness, ownerId);
		expect(ownerTextAfter.split("【用户答复转交").length - 1).toBe(1);
		await opened.harness.close(context);
	});

	it("超时未答不擅自决策：open 问题过 until → 对账置 expired，分派保持 needs_user、owner 无自拟指令", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		const { record } = await requestOnce(opened, NEEDS_USER, ASK_USER);
		const questionId = record?.questionId!;
		const question = await questionOf(opened, questionId);
		// 不投递答复：手动钟一次性推过「sleeping until 与问题 until」两者再 resume（不能用 nextRound——
		// 它内部 advanceClock(until+1) 会把钟回拨到问题 until 之前，过期对账永不命中）
		const sleeping = await awaitSleeping(opened.harness, opened.taskId);
		advanceClock(Math.max(sleeping.until, question!.until) + 1);
		opened.harness.resume();
		await awaitSleepingRound(opened.harness, opened.taskId, 4);

		expect((await questionOf(opened, questionId))?.status).toBe("expired");
		// 分派保持待用户挂起（spec 场景「超时未答不擅自决策」）
		const after = await dispatchOf(opened, "c.md");
		expect(after?.status).toBe("needs_user");
		const ownerId = record!.ownerConversationId;
		// owner 无任何自拟指令（无 relay、无裁决）
		expect(await opened.storage.submissionByRequest(ownerId, `router:relay:${questionId}`, context)).toBeUndefined();
		expect(await opened.storage.submissionByRequest(ownerId, "router:ruling:c.md:1", context)).toBeUndefined();
		expect(await transcriptText(opened.harness, ownerId)).not.toContain("router 裁决");
		await opened.harness.close(context);
	});

	it("问题跨扫描周期仍可答：周期到点唤醒不作废问题（再次入睡换新代数的答复键）；HTTP 端点按当前代数投递 → 提前唤醒并转交", async () => {
		const opened = await openRouterHarness({ scanSubmission: firstRoundSubmission() });
		// 先完成派单与请示，再起 HTTP 服务器：await listen 会让出事件循环，抢先于 requestOnce 的应答队列装填
		const { record } = await requestOnce(opened, NEEDS_USER, ASK_USER);
		const server = await startQuestionServer(opened.harness, nowClock);
		try {
			const questionId = record?.questionId!;
			const ownerId = record!.ownerConversationId;
			// 第 3 轮 sleeping 无人答复 → 周期到点唤醒：上一窗口的答复键随截止过期，但问题不受影响（TTL 未到）
			await nextRound(opened.harness, opened.taskId);
			const fourth = await awaitSleepingRound(opened.harness, opened.taskId, 4);
			const question = await questionOf(opened, questionId);
			expect(question?.status).toBe("open");
			// 再次入睡用全新代数的答复键（过期键不可复用——再列会被 durable 拒绝而任务 fault）
			expect(fourth.signals).toContainEqual({ signal: "workbench.answer", key: wakeKey(question!.key, 4) });
			// 用户经 HTTP 端点答复：等待方是 router 常驻任务 → 端点按 doc.round 现取代数投递 → 命中当前窗口的键
			const response = await fetch(`${server.base}/api/questions/${encodeURIComponent(questionId)}/answer`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ answer: "选方向 A，先做最小修复。" }),
			});
			expect(response.status).toBe(200);
			expect(((await response.json()) as { status: string }).status).toBe("answered");
			// 答复 signal 提前唤醒 → 第 4 轮 gate 转交 owner（不等到下一周期）
			await awaitSleepingRound(opened.harness, opened.taskId, 5);
			expect((await dispatchOf(opened, "c.md"))?.status).toBe("dispatched");
			expect(await opened.storage.submissionByRequest(ownerId, `router:relay:${questionId}`, context)).toBeDefined();
			expect(await transcriptText(opened.harness, ownerId)).toContain("【用户答复转交 · 第 4 轮】");
		} finally {
			await server.close();
			await opened.harness.close(context);
		}
	});
});
