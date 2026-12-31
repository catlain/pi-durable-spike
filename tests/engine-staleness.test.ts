// 引擎副本过期自检纯函数测试（durable-ext/engine-staleness.ts；批 T 任务 6.17，design D16 ②）。
// 断言面（任务书「过期自检纯函数」）：banner 解析正确 / hash 一致不报 / 不一致报（含两侧 hash 与
// 重打包指引）/ banner 缺失跳过。不测 reportEngineStaleness 的控制台行为——设计取舍（D16 ②）：
// pi-backlog 的每次无关提交都会打断 spike 测试，自检只落在「起实例前」这个唯一要紧的时点。
import { describe, expect, it } from "vitest";
import { parseBannerHash, stalenessWarning } from "../durable-ext/engine-staleness";

const bannerOf = (hash: string) =>
	`// generated from pi-backlog@${hash} 2026-12-31T07:05:49.089Z by scripts/bundle-engines.mjs — do not edit`;

describe("engine-staleness 纯函数（批 T 6.17）", () => {
	it("banner 解析：从引擎产物文本提取来源短 hash", () => {
		const engineText = `${bannerOf("78550ca")}\n// pi-backlog 执行层...\nexport { executeClose };`;
		expect(parseBannerHash(engineText)).toBe("78550ca");
	});

	it("banner 缺失（老产物无戳 / 空文本）→ undefined，调用方静默跳过", () => {
		expect(parseBannerHash("// 没有来源戳的旧产物\nexport {};")).toBeUndefined();
		expect(parseBannerHash("")).toBeUndefined();
	});

	it("hash 一致 → 不输出警告", () => {
		expect(stalenessWarning("78550ca", "78550ca")).toBeUndefined();
	});

	it("hash 不一致 → 一行警告，含两侧 hash 与重打包指引", () => {
		const warning = stalenessWarning("78550ca", "999999f");
		expect(warning).toContain("78550ca");
		expect(warning).toContain("999999f");
		expect(warning).toContain("npm run bundle:engines");
	});

	it("任一侧未知（banner 缺失 / git 不可用）→ undefined（静默跳过，不阻碍启动）", () => {
		expect(stalenessWarning(undefined, "999999f")).toBeUndefined();
		expect(stalenessWarning("78550ca", undefined)).toBeUndefined();
	});
});
