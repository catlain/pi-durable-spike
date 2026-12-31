/**
 * @vitest-environment happy-dom
 */
// 问用户通道前端组件测试（change durable-router-owner-worker §2b 任务 2.4）。
// 契约对齐 durable-ext/question-http.ts 实况：
// - GET  /api/questions → 200 { questions: QuestionRecord[] }（只含 open 且等待方 live 的记录）
// - POST /api/questions/:id/answer → 200 { id, status: "answered" }（duplicate 幂等）；
//   409/404/400 { error }（非 open / 已过期 / 未找到）；错误经 api() 助手以 `<status> <body>` 抛出。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import App from "./App.vue";

// 与 durable-ext/question-store.ts 的 QuestionRecord 字段对齐的 open 记录夹具
const q1 = {
	id: "t1:1",
	taskId: "t1",
	key: "1",
	question: "要用哪个方案？",
	context: "A 更快，B 更稳",
	askedAt: Date.now(),
	until: Date.now() + 3600_000,
	status: "open",
};

let openQuestions: unknown[] = [];
let answerHandler: ((url: string, body: unknown) => { status: number; body: unknown }) | null = null;

function jsonResponse(body: unknown, status = 200) {
	return {
		ok: status < 400,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = String(input);
	if (url.endsWith("/api/questions")) return jsonResponse({ questions: openQuestions });
	if (url.includes("/api/questions/") && url.endsWith("/answer")) {
		const handled = answerHandler?.(url, JSON.parse(String(init?.body)));
		if (handled) return jsonResponse(handled.body, handled.status);
		return jsonResponse({ id: "x", status: "answered" });
	}
	return jsonResponse({ conversations: [] });
});

beforeEach(() => {
	openQuestions = [{ ...q1 }];
	answerHandler = null;
	fetchMock.mockClear();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

async function mountApp() {
	const wrapper = mount(App);
	await flushPromises(); // onMounted → tick → refreshList/refreshQuestions 完成
	return wrapper;
}

describe("问用户通道前端（任务 2.4）", () => {
	it("轮询展示待答问题的问题文案与上下文", async () => {
		const wrapper = await mountApp();
		const items = wrapper.findAll('[data-testid="question-item"]');
		expect(items).toHaveLength(1);
		expect(items[0]!.text()).toContain("要用哪个方案？");
		expect(items[0]!.text()).toContain("A 更快，B 更稳");
		wrapper.unmount();
	});

	it("提交答复 POST 到 answer 端点（body 含 answer），成功后问题移出待答列表", async () => {
		let posted: { url: string; body: unknown } | null = null;
		answerHandler = (url, body) => {
			posted = { url, body };
			openQuestions = []; // 后端置 answered → 重拉 GET 不再返回
			return { status: 200, body: { id: q1.id, status: "answered" } };
		};
		const wrapper = await mountApp();
		await wrapper.find('[data-testid="question-input"]').setValue("就用 A");
		await wrapper.find('[data-testid="question-submit"]').trigger("submit");
		await flushPromises();
		expect(posted).not.toBeNull();
		expect(posted!.url).toBe("/api/questions/t1%3A1/answer");
		expect(posted!.body).toEqual({ answer: "就用 A" });
		expect(wrapper.findAll('[data-testid="question-item"]')).toHaveLength(0);
		wrapper.unmount();
	});

	it("答复被拒（409）时展示端点错误原因，条目保留在待答列表", async () => {
		answerHandler = () => ({ status: 409, body: { error: "question expired" } });
		const wrapper = await mountApp();
		await wrapper.find('[data-testid="question-input"]').setValue("迟到的答复");
		await wrapper.find('[data-testid="question-submit"]').trigger("submit");
		await flushPromises();
		expect(wrapper.find('[data-testid="question-error"]').text()).toBe("question expired");
		expect(wrapper.findAll('[data-testid="question-item"]')).toHaveLength(1);
		wrapper.unmount();
	});
});
