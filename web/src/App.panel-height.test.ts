/**
 * @vitest-environment happy-dom
 */
// 待答问题面板高度（flow durable-workbench-web-ui D1）：拖拽条调高、localStorage 记住、重新挂载恢复、双击切换、窗口变小夹取。
// happy-dom 的指针事件不完整：用 MouseEvent 携带 clientY、以 pointer 事件名派发——组件逻辑只依赖 clientY。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import App from "./App.vue";

const KEY = "workbench.questionsPanelHeight";
const DEFAULT_PX = 360; // App.vue PANEL_DEFAULT_PX
const MIN_PX = 96; // App.vue PANEL_MIN_PX
const HEADROOM_PX = 200; // App.vue PANEL_HEADROOM_PX：面板之外至少留的高度

const openQuestion = {
	id: "t1:1",
	taskId: "t1",
	key: "1",
	question: "要用哪个方案？",
	context: "A 更快，B 更稳",
	askedAt: Date.now(),
	until: Date.now() + 3600_000,
	status: "open",
};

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
	if (url.endsWith("/api/questions")) return jsonResponse({ questions: [openQuestion] });
	return jsonResponse({ conversations: [] });
});

const ORIGINAL_INNER_HEIGHT = window.innerHeight;

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
	window.innerHeight = ORIGINAL_INNER_HEIGHT;
});

type Wrapper = Awaited<ReturnType<typeof mountApp>>;
async function mountApp() {
	const wrapper = mount(App);
	await flushPromises(); // onMounted → tick → refreshList / refreshQuestions 完成
	return wrapper;
}
function pointer(target: EventTarget, type: string, clientY: number) {
	target.dispatchEvent(new MouseEvent(type, { clientY, bubbles: true }));
}
/** 在拖拽条上按下（fromY），移到 toY，松开 */
async function drag(wrapper: Wrapper, fromY: number, toY: number) {
	pointer(wrapper.get('[data-testid="questions-resize-handle"]').element, "pointerdown", fromY);
	pointer(window, "pointermove", toY);
	await nextTick();
	pointer(window, "pointerup", toY);
	await nextTick();
}
function heightOf(wrapper: Wrapper): string {
	return (wrapper.get('[data-testid="questions"]').element as HTMLElement).style.height;
}
const maxFor = (innerHeight: number) => innerHeight - HEADROOM_PX;

describe("待答问题面板高度（拖拽条，design D1）", () => {
	it("默认 360px；往上拖 200px 变高到 560px，松开后高度记进 localStorage", async () => {
		const wrapper = await mountApp();
		expect(heightOf(wrapper)).toBe(`${DEFAULT_PX}px`);
		await drag(wrapper, 500, 300);
		expect(heightOf(wrapper)).toBe(`${DEFAULT_PX + 200}px`);
		expect(localStorage.getItem(KEY)).toBe(String(DEFAULT_PX + 200));
		// 拖拽期间的「禁选中」在松开后撤掉
		expect(document.body.classList.contains("select-none")).toBe(false);
		wrapper.unmount();
	});

	it("往下拖变矮，但不低于下限 96px；往上拖过头不超过「窗口高 − 200」", async () => {
		const wrapper = await mountApp();
		await drag(wrapper, 100, 5000);
		expect(heightOf(wrapper)).toBe(`${MIN_PX}px`);
		await drag(wrapper, 5000, 0);
		expect(heightOf(wrapper)).toBe(`${maxFor(ORIGINAL_INNER_HEIGHT)}px`);
		wrapper.unmount();
	});

	it("重新挂载时恢复记住的高度；坏值（非数字 / 负数）回退默认", async () => {
		localStorage.setItem(KEY, "500");
		const first = await mountApp();
		expect(heightOf(first)).toBe("500px");
		first.unmount();

		localStorage.setItem(KEY, "abc");
		const second = await mountApp();
		expect(heightOf(second)).toBe(`${DEFAULT_PX}px`);
		second.unmount();

		localStorage.setItem(KEY, "-20");
		const third = await mountApp();
		expect(heightOf(third)).toBe(`${DEFAULT_PX}px`);
		third.unmount();
	});

	it("记住的高度超过当前窗口时，挂载即夹到「窗口高 − 200」", async () => {
		window.innerHeight = 600;
		localStorage.setItem(KEY, "900");
		const wrapper = await mountApp();
		expect(heightOf(wrapper)).toBe(`${maxFor(600)}px`);
		wrapper.unmount();
	});

	it("双击拖拽条：展开到最大；再双击还原到之前选定的高度", async () => {
		localStorage.setItem(KEY, "500");
		const wrapper = await mountApp();
		const handle = wrapper.get('[data-testid="questions-resize-handle"]').element;
		handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		await nextTick();
		expect(heightOf(wrapper)).toBe(`${maxFor(ORIGINAL_INNER_HEIGHT)}px`);
		expect(localStorage.getItem(KEY)).toBe(String(maxFor(ORIGINAL_INNER_HEIGHT)));

		handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		await nextTick();
		expect(heightOf(wrapper)).toBe("500px");
		expect(localStorage.getItem(KEY)).toBe("500");
		wrapper.unmount();
	});

	it("窗口变小（resize）时重新夹取高度", async () => {
		const wrapper = await mountApp();
		expect(heightOf(wrapper)).toBe(`${DEFAULT_PX}px`);
		window.innerHeight = 400;
		window.dispatchEvent(new Event("resize"));
		await nextTick();
		expect(heightOf(wrapper)).toBe(`${maxFor(400)}px`);
		wrapper.unmount();
	});

	it("没有按下拖拽条时，pointermove 不改高度", async () => {
		const wrapper = await mountApp();
		pointer(window, "pointermove", 0);
		await nextTick();
		expect(heightOf(wrapper)).toBe(`${DEFAULT_PX}px`);
		wrapper.unmount();
	});
});
