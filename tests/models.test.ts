// 会话模型分角色契约（2026-01-02 用户裁决：Router → GLM 5.4 / owner → GLM 5.3 Flash）。
// 锁两条：① ensureRouterSession 显式传 ownerModel 时写入 RouterDoc.ownerModel 且不覆盖 model；
// ② 缺省不传时 ownerModel 回落 model（design D9 原三层统一形态，测试夹具 / 老 doc 兼容）。
// 只测 doc 写入面——owner 派单读 doc.ownerModel ?? doc.model 的传导由 owner-integration（缺省路径）+ typecheck 覆盖。
import { describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, Harness } from "@earendil-works/pi-durable";
import { ensureRouterSession } from "../durable-ext/router";
import { RouterDoc } from "../durable-ext/router-doc";
import { FAUX_MODEL, context } from "./support/router-harness";
import { harnessRegistry } from "./support/harness-registry";

describe("会话模型分角色（RouterDoc.model / ownerModel）", () => {
	async function open() {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const harness = await Harness.open(new MemoryStorage(), { models, registry: harnessRegistry() }, context);
		return harness;
	}

	it("显式传 ownerModel：写入 RouterDoc.ownerModel，model 保持原值", async () => {
		const harness = await open();
		const ownerModel = { provider: "faux", modelId: "faux-owner" };
		const r = await ensureRouterSession(harness, { model: FAUX_MODEL, ownerModel, context, autoStart: false });
		expect(r.reused).toBe(false);
		const doc = await harness.snapshot(RouterDoc, context);
		expect(doc?.model).toEqual(FAUX_MODEL);
		expect(doc?.ownerModel).toEqual(ownerModel);
		await harness.close(context);
	});

	it("缺省不传 ownerModel：回落 model（D9 原形态）；复用分支传新 ownerModel 时回写", async () => {
		const harness = await open();
		await ensureRouterSession(harness, { model: FAUX_MODEL, context, autoStart: false });
		let doc = await harness.snapshot(RouterDoc, context);
		expect(doc?.ownerModel).toEqual(FAUX_MODEL);
		// 第二次调用走复用分支：传不同 ownerModel → 回写
		const ownerModel2 = { provider: "faux", modelId: "faux-owner-2" };
		const r2 = await ensureRouterSession(harness, { model: FAUX_MODEL, ownerModel: ownerModel2, context, autoStart: false });
		expect(r2.reused).toBe(true);
		doc = await harness.snapshot(RouterDoc, context);
		expect(doc?.ownerModel).toEqual(ownerModel2);
		expect(doc?.model).toEqual(FAUX_MODEL);
		await harness.close(context);
	});
});
