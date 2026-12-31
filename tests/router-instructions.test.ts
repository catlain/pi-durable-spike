// router 会话 instructions 接线测试（change durable-router-owner-worker 任务 3.8；design D12：
// router 的判断口径由会话 instructions 承载，新建与复用两分支均 configure instructions，
// spec 场景「存量 router 会话获得更新后的判断口径」「有会话在做则不派单」）。
// 断言面：
// - 「新建分支」：configure 携带 ROUTER_INSTRUCTIONS（vi.mock 透传拦截调用参数）+ faux 捕获的
//   scan 请求 system 消息含 instructions 标记句（行为面）。
// - 「复用分支重配」：二次 ensureRouterSession 走复用分支（reused=true），且该会话**最后一次**
//   configure 调用（= 复用分支）携带当前 ROUTER_INSTRUCTIONS——若复用分支漏配，最后一次调用
//   只含 extensions.remove、instructions 为 undefined，断言即红（判别性成立）。
// - 「四分类 in_flight 可解析且不派单」「未知类别整块作废」（严格口径回归）；派单以 router 给出的
//   to_dispatch 为准（design D11 修订：派哪条由 router 判断，程序只校验名额与类别）。
// 隔离纪律：MemoryStorage + 手动钟 + faux 路由，绝不触碰 ~/.pi/durable/workbench.sqlite；
// 假条目名（instr- 前缀）与真实清单零撞车。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { configure, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { QuestionExtension } from "../durable-ext/question";
import { ensureRouterSession, RouterExtension } from "../durable-ext/router";
import { ROUTER_INSTRUCTIONS } from "../durable-ext/router-instructions";
import { OwnerReportExtension, SubagentExtension } from "../durable-ext/subagent";
import { RouterDoc } from "../durable-ext/router-doc";
import { fauxAssistantMessage, textOf, waitFor } from "./support/faux-chat";
import { armRoute, awaitSleepingRound, context, FAUX_MODEL, nowClock, openRouterHarness, RULING_MALFORMED, routerRoute, type RouterOpened } from "./support/router-harness";
import { firstRoundSubmission } from "./support/scan-fixtures";

// 透传 mock：configure 行为不变，记录调用参数（判别两分支是否带 instructions）
vi.mock("@earendil-works/pi-durable", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-durable")>();
	return { ...actual, configure: vi.fn(actual.configure) };
});

/** instructions 的标记句（仅 ROUTER_INSTRUCTIONS 含有；输出契约 / OWNER_INSTRUCTIONS 均无）。 */
const MARKER = "像 agent 一样看，但要有节制";
/** 分诊口径标记句（批 R1 任务 6.9，design D15 ①：分诊归 router，拿不准按 change）。 */
const TRIAGE_MARKER = "拿不准按 change";

/** faux 请求 system 消息的全文（pi-durable 的 systemEntry：content 恒空串，sections 文本承载在
 * message.sections 字段——prompt.js systemEntry / renderSections，取 sections 值拼接）。 */
function systemText(message: { role: string; content: unknown; sections?: Record<string, string | null> } | undefined): string {
	if (message === undefined || message.sections === undefined) return "";
	return Object.values(message.sections).filter((value): value is string => typeof value === "string").join("\n");
}

/** faux 路由（记录每条请求的全部 system 消息文本拼接；扫描/裁决/owner 按最后一条非 system 消息分流）。 */
function captureRoute(scanAnswer: string, systemTexts: string[]): FauxResponseStep {
	return (request) => {
		const systemAll = request.messages
			.filter((message) => message.role === "system")
			.map((message) => systemText(message as { role: string; content: unknown; sections?: Record<string, string | null> }))
			.join("\n");
		systemTexts.push(systemAll);
		const last = [...request.messages].reverse().find((message) => message.role !== "system");
		const text = textOf(last as { role: string; content: unknown } | undefined);
		if (text?.includes("轮扫描")) return fauxAssistantMessage(scanAnswer);
		if (text?.includes("向你请示")) return fauxAssistantMessage(RULING_MALFORMED);
		return fauxAssistantMessage("收到。");
	};
}

/** harness 工厂（同构 openRouterHarness，路由换 captureRoute 收集 system 消息文本）。 */
async function openInstrHarness(scanAnswer: string): Promise<{ opened: RouterOpened; systemTexts: string[] }> {
	const opened = await buildHarness();
	const systemTexts: string[] = [];
	armRoute(opened, captureRoute(scanAnswer, systemTexts));
	return { opened, systemTexts };
}

/** 仅建 harness 不 ensure（用例 ② 手动控制两次 ensureRouterSession：新建 + 复用）。 */
async function buildHarness(): Promise<RouterOpened> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(RouterExtension);
	registry.install(SubagentExtension);
	// 批 R2 任务 6.11 拆分：report_to_router 独立扩展（与 router-harness.ts 同款）
	registry.install(OwnerReportExtension);
	registry.install(QuestionExtension);
	const storage = new MemoryStorage();
	const harness = await Harness.open(storage, { models, registry, now: () => nowClock() }, BACKGROUND_CONTEXT);
	const session = await ensureRouterSession(harness, { model: FAUX_MODEL, context, autoStart: true });
	harness.resume();
	return { faux, harness, storage, conversationId: session.conversationId, taskId: session.taskId };
}

/** 四分类（含 in_flight）+ to_dispatch 的提交形态（6.18 design D17）：instr-e.md 有人在推进（不派），instr-f.md 无人认领且被选中（派）。 */
const IN_FLIGHT_SUBMISSION = {
	classifications: [
		{ file: "instr-e.md", category: "in_flight" as const, note: "有会话正在推进" },
		{ file: "instr-f.md", category: "needs_dispatch" as const, note: "无人认领" },
	],
	toDispatch: [
		{ file: "instr-f.md", reason: "无人认领且开工条件齐备", route: "change" as const, triageReason: "涉及跨文件协调" },
	],
};

describe("router 会话 instructions 接线（任务 3.8，design D12）", () => {
	let configureMock: ReturnType<typeof vi.mocked<typeof configure>>;

	beforeEach(() => {
		configureMock = vi.mocked(configure);
		configureMock.mockClear(); // 只清调用记录；透传实现不重置（vi.fn(actual.configure) 各用例共用）
	});

	it("用例 ①：新建分支 configure 携带 ROUTER_INSTRUCTIONS，faux scan 请求 system 消息含标记句", async () => {
		const { opened, systemTexts } = await openInstrHarness("结论已提交。");
		// configure 调用参数面：新建分支的 configure（router 会话）带 instructions
		const routerConfigures = configureMock.mock.calls.filter(([, id]) => id === opened.conversationId);
		expect(routerConfigures.length).toBeGreaterThanOrEqual(1);
		expect(routerConfigures[0]?.[2]?.instructions).toBe(ROUTER_INSTRUCTIONS);
		// 行为面：scan 请求的 system 消息（sections 载荷）含 instructions 标记句（模型实际收到口径）
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		expect(systemTexts.some((text) => text.includes(MARKER))).toBe(true);
		// 分诊口径（任务 6.9）：模型实际收到的口径含分诊判据与「拿不准按 change」
		expect(systemTexts.some((text) => text.includes(TRIAGE_MARKER))).toBe(true);
		await opened.harness.close(context);
	});

	it("用例 ②：复用分支重配——二次 ensureRouterSession 走复用且该会话最后一次 configure 带当前 instructions", async () => {
		const opened = await buildHarness(); // 内部首次 ensure = 新建分支（reused=false）
		// 二次调用：状态 doc 已记且任务 live → 复用分支（reused=true）
		const second = await ensureRouterSession(opened.harness, { model: FAUX_MODEL, context, autoStart: true });
		expect(second.reused).toBe(true);
		expect(second.conversationId).toBe(opened.conversationId);
		// 判别性断言：该会话**最后一次** configure（= 复用分支）携带当前 ROUTER_INSTRUCTIONS——
		// 若复用分支漏配，最后一次调用只含 extensions.remove、instructions 为 undefined，此断言即红
		const routerConfigures = configureMock.mock.calls.filter(([, id]) => id === opened.conversationId);
		expect(routerConfigures.length).toBeGreaterThanOrEqual(2); // 新建一次 + 复用重配一次
		const last = routerConfigures[routerConfigures.length - 1];
		expect(last?.[2]?.instructions).toBe(ROUTER_INSTRUCTIONS);
		// 行为面：重配后的下一轮 scan 请求 system 消息含标记句（存量会话获得更新后的口径）
		const systemTexts: string[] = [];
		armRoute(opened, captureRoute("结论已提交。", systemTexts));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);
		expect(systemTexts.some((text) => text.includes(MARKER))).toBe(true);
		expect(systemTexts.some((text) => text.includes(TRIAGE_MARKER))).toBe(true);
		await opened.harness.close(context);
	});

	it("用例 ③：in_flight 条目可解析、写回 classifications、不建 owner（仅 needs_dispatch 派）", async () => {
		const opened = await openRouterHarness({
			scanSubmission: { round: 1, submittedAt: 0, ...IN_FLIGHT_SUBMISSION },
		});
		armRoute(opened, routerRoute("结论已提交。"));
		await awaitSleepingRound(opened.harness, opened.taskId, 2);

		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 两条结论都写回（in_flight 是合法类别，不再整块作废）
		expect(Object.keys(doc?.classifications ?? {}).sort()).toEqual(["instr-e.md", "instr-f.md"].sort());
		expect(doc?.classifications["instr-e.md"]).toMatchObject({ category: "in_flight", round: 1 });
		expect(doc?.classifications["instr-f.md"]).toMatchObject({ category: "needs_dispatch", round: 1 });
		// 只派 needs_dispatch 且列入 to_dispatch 的：台账仅 instr-f.md（假名不匹配真实清单 → 未匹配者保持模型输出顺序）
		expect(Object.keys(doc?.dispatches ?? {})).toEqual(["instr-f.md"]);
		expect(doc?.dispatches["instr-f.md"]).toMatchObject({ status: "dispatched", round: 1 });
		expect(doc?.dispatches["instr-e.md"]).toBeUndefined();
		await opened.harness.close(context);
	});

	it("用例 ④：无本轮提交（提交被拒形态）——本轮不写结论、不派单、循环照常推进", async () => {
		// 6.18 design D17：不合格提交（如未知类别）被工具拒绝 → doc 无 scanSubmission；
		// dispatch 相位留痕跳过（console.error 断言在 router-dispatch.test.ts），断言面 = 空、空、循环推进
		const opened = await openRouterHarness();
		await awaitSleepingRound(opened.harness, opened.taskId, 2);

		const doc = await opened.harness.snapshot(RouterDoc, context);
		// 严格口径：非法类别 → 整块作废（classifications 空、无分派）
		expect(Object.keys(doc?.classifications ?? {})).toEqual([]);
		expect(Object.keys(doc?.dispatches ?? {})).toEqual([]);
		// 循环未被解析失败卡死：任务已进入第 1 轮 sleeping（awaitSleepingRound 已断言 checkpoint.round=2）
		await opened.harness.close(context);
	});
});
