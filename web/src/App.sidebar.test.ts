/**
 * @vitest-environment happy-dom
 */
// 侧栏与滚动行为前端测试（change durable-router-owner-worker 5.1 run5 观察）。
// 契约对齐 durable-ext/conversation-list.ts 实况：
// - GET /api/conversations/all → 200 { conversations: ConversationListing[] }（全量会话，含程序创建的
//   router / owner / subagent 子会话；字段 id / title / role / running / note?）
// 侧栏按「活跃中 / 静止」分组、组内按角色 router → owner → worker → default；挂载与点「刷新」时读列表
// （每秒轮询不重读）。transcript 贴底跟随只在用户停在底部附近时生效，往上翻看时不被拽回底部。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import App from "./App.vue";

let allList: unknown[] = [];
let listCalls = 0;

function jsonResponse(body: unknown, status = 200) {
	return {
		ok: status < 400,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
	const url = String(input);
	if (url === "/api/conversations/all") {
		listCalls += 1;
		return jsonResponse({ conversations: allList });
	}
	if (/\/api\/conversations\/\d+$/.test(url)) return jsonResponse({ entries: [], running: false, lastSettlement: null });
	return jsonResponse({ questions: [] });
});

beforeEach(() => {
	allList = [];
	listCalls = 0;
	fetchMock.mockClear();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	location.hash = "";
});

const fetchedUrls = () => fetchMock.mock.calls.map((call) => String(call[0]));

describe("侧栏：全量会话分组与刷新", () => {
	it("按「活跃中 / 静止」分组，组内按角色 router → owner → worker → default 排列，点进去即打开", async () => {
		allList = [
			{ id: 191, title: "Router", role: "router", running: false, note: "睡眠至 10:53" },
			{ id: 315, title: "worker · 子代理", role: "worker", running: false },
			{ id: 211, title: "owner · 20261230-222926-12", role: "owner", running: true, note: "change · dispatched · 第 1 轮" },
			{ id: 7, title: "utf8-probe", role: "default", running: false },
			{ id: 62, title: "tools-test", role: "default", running: true },
		];
		const wrapper = mount(App);
		await flushPromises();
		expect(fetchedUrls()).toContain("/api/conversations/all");
		expect(wrapper.findAll('[data-testid="conv-group"]').map((g) => g.text())).toEqual(["活跃中（2）", "静止（3）"]);
		expect(wrapper.findAll('[data-testid="conv-role"]').map((r) => r.text())).toEqual(["owner", "default", "router", "worker", "default"]);
		const titles = wrapper.findAll('[data-testid="conv-item"]').map((item) => item.find("div").text());
		expect(titles).toEqual(["owner · 20261230-222926-12", "tools-test", "Router", "worker · 子代理", "utf8-probe"]);
		// 副标题现状随条目展示；点击条目打开该会话
		expect(wrapper.findAll('[data-testid="conv-item"]')[0]!.text()).toContain("change · dispatched · 第 1 轮");
		await wrapper.findAll('[data-testid="conv-item"]')[2]!.trigger("click");
		await flushPromises();
		expect(fetchedUrls()).toContain("/api/conversations/191");
		expect(location.hash).toBe("#191");
		wrapper.unmount();
	});

	it("缺 role / running 的条目归 default 且视为静止（兼容只回 id/title 的列表）", async () => {
		allList = [{ id: 9, title: "legacy" }];
		const wrapper = mount(App);
		await flushPromises();
		expect(wrapper.findAll('[data-testid="conv-group"]').map((g) => g.text())).toEqual(["活跃中（0）", "静止（1）"]);
		expect(wrapper.findAll('[data-testid="conv-role"]').map((r) => r.text())).toEqual(["default"]);
		expect(wrapper.find('[data-testid="conv-item"]').find("div").text()).toBe("legacy");
		wrapper.unmount();
	});

	it("点「刷新」重新读取当前会话列表（每秒轮询不重读）", async () => {
		const wrapper = mount(App);
		await flushPromises();
		expect(listCalls).toBe(1);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		// 已挂载的轮询定时器是真实定时器，这里只验证点击刷新：再点一次多读一次
		allList = [{ id: 211, title: "owner · x", role: "owner", running: false }];
		await wrapper.find('[data-testid="conv-refresh"]').trigger("click");
		await flushPromises();
		expect(listCalls).toBe(2);
		expect(wrapper.findAll('[data-testid="conv-item"]').map((i) => i.find("div").text())).toEqual(["owner · x"]);
		wrapper.unmount();
		vi.useRealTimers();
	});
});

describe("会话 URL 直达（#<id>）", () => {
	it("挂载时按 hash 打开会话（不在「新建」索引里的 router / owner 也能直达）", async () => {
		location.hash = "#211";
		const wrapper = mount(App);
		await flushPromises();
		expect(fetchedUrls()).toContain("/api/conversations/211");
		expect(wrapper.text()).toContain("会话 #211");
		wrapper.unmount();
	});

	it("hash 变化即切换会话", async () => {
		const wrapper = mount(App);
		await flushPromises();
		expect(fetchedUrls()).not.toContain("/api/conversations/211");
		location.hash = "#211";
		window.dispatchEvent(new Event("hashchange"));
		await flushPromises();
		expect(fetchedUrls()).toContain("/api/conversations/211");
		wrapper.unmount();
	});
});

describe("transcript 贴底跟随", () => {
	it("用户往上翻看时不被轮询拽回底部；停回底部附近才恢复跟随；切换会话从底部开始", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		location.hash = "#211";
		const wrapper = mount(App);
		await flushPromises();
		const log = wrapper.find('[data-testid="log"]').element as HTMLElement;
		// happy-dom 没有布局：手工给出滚动几何（内容高 / 视口高 / 当前位置）
		let scrollHeight = 1000;
		let scrollTop = 0;
		Object.defineProperty(log, "scrollHeight", { get: () => scrollHeight, configurable: true });
		Object.defineProperty(log, "clientHeight", { get: () => 200, configurable: true });
		Object.defineProperty(log, "scrollTop", {
			get: () => scrollTop,
			set: (value: number) => {
				scrollTop = value;
			},
			configurable: true,
		});
		const scrollTo = vi
			.spyOn(log, "scrollTo")
			.mockImplementation((options?: ScrollToOptions | number) => void (scrollTop = typeof options === "object" ? (options.top as number) : (options as number)));

		// ① 用户往上翻看（离底 700px）：新内容到达也不拽回底部
		scrollTop = 100;
		scrollHeight = 1400;
		await vi.advanceTimersByTimeAsync(1000);
		await flushPromises();
		expect(scrollTo).not.toHaveBeenCalled();
		expect(scrollTop).toBe(100);

		// ② 翻回底部附近（离底 20px ≤ 阈值）：恢复跟随，滚到最新
		scrollTop = 1380;
		await vi.advanceTimersByTimeAsync(1000);
		await flushPromises();
		expect(scrollTo).toHaveBeenCalledTimes(1);
		expect(scrollTo).toHaveBeenLastCalledWith({ top: 1400 });

		// ③ 再次往上翻：停止跟随；此时切换会话 → 强制从底部开始
		scrollTo.mockClear();
		scrollTop = 0;
		await vi.advanceTimersByTimeAsync(1000);
		await flushPromises();
		expect(scrollTo).not.toHaveBeenCalled();
		location.hash = "#191";
		window.dispatchEvent(new Event("hashchange"));
		await flushPromises();
		expect(scrollTo).toHaveBeenCalledTimes(1);
		wrapper.unmount();
	});
});
