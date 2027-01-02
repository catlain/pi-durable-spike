// dispatch phase 实现（change durable-router-owner-worker §3 任务 3.3 / 3.7 / 3.9：派单选择归 router，
// 候选顺序 = to_dispatch「最该派 → 最不该派」有序清单；design D11 修订，用户裁决 2026-12-30）。批 T 任务
// 6.18（design D17）：结论载体 = doc.scanSubmission（router 经 submit_scan_result 工具内校验后写入），
// 本相位只读它——无本轮提交 = 本轮不派单，console.error + runtime.report 留痕。批 B（durable-router-pr-gate
// 任务 2.3）：commit 前建 worktree、owner cwd = 检出簇根、worktrees 随分派记录同一 commit 写入（接线在
// dispatch-worktree.ts）。
// 流程：读 doc.scanSubmission → 同一 durable commit：
// ① RouterDoc.classifications 写回（每轮全量覆写，design D3 结论供复核）；
// ② 对 to_dispatch 队首起、属本轮 needs_dispatch 且无活跃分派记录的条目，按剩余名额建 per-dispatch
//    background anchor + owner 会话 + 记分派（先记录后提交，崩溃重放幂等，design D1 / D8）；同一
//    commit 内先统计非 closed 分派数得剩余名额（MAX_ACTIVE_DISPATCHES，design D11），名额用尽的
//    条目只写分类结论、不建 owner；closed 记录释放名额，再次被 router 选中时重派；
// ③ 逐条向 owner 投任务书（requestId `router:dispatch:<file>:<round>`；去重按 conversation 作用域，
//    同轮重放补投安全）。
// 程序只做确定性校验（design D11 / spec「活跃分派数量有上限，派哪条由 router 判断」）：file 须属本轮 needs_dispatch、
// 按剩余名额从 to_dispatch 队首取用；未列入 / 非法不派并留痕；to_dispatch 缺失或非数组 → 本轮不派单；SHALL NOT 自行排序。
import type { Context } from "@earendil-works/chord/context";
import { configure, type ConversationId, type EntryId, type TaskRuntime } from "@earendil-works/pi-durable";
import { Anchor } from "./anchor.ts";
import { collectDispatchCandidates, dispatchBrief } from "./dispatch-brief.ts";
import { dispatchOwnerCwd, prepareDispatchWorktrees } from "./dispatch-worktree.ts";
import { OWNER_INSTRUCTIONS } from "./owner-instructions.ts";
import { flipAndRecord, reconcileDispatchRecords } from "./router-close.ts";
import type { RouterLoopState } from "./router-doc.ts";
import { activeDispatchCount, DEFAULT_ROUTER_CWD, MAX_ACTIVE_DISPATCHES, RouterDoc } from "./router-doc.ts";
import { RouterScanSubmitExtension } from "./router-submit.ts";
import { collectInProgressFiles } from "./scan-input.ts";
import type { TriageRoute } from "./scan-contract.ts";
import { OwnerReportExtension, SubagentExtension } from "./subagent.ts";

/** dispatch / gate phase 实现函数共用的 runtime 类型（defineTask 的 H 缺省 object）。 */
export type LoopRuntime = TaskRuntime<null, RouterLoopState, null, object>;

/**
 * dispatch phase 主体（router-loop.ts 的 dispatch handler 调用；推进 checkpoint 由调用方收尾）。
 * 批 T 任务 6.18（design D17）：只读 doc.scanSubmission（router 经 submit_scan_result 提交、工具内
 * 校验合格的结果），不再解析 scan 轮回答文本——answer 参数保留兼容 router-loop.ts 既有调用形态
 *（checkpoint.answer 不再消费）。无本轮提交 = 「出口没交出合格品」的显式状态：console.error（控制台
 * 可见）+ runtime.report（durable 任务留痕），本轮不派单，循环照常推进；白跑可见但不假装有结论。
 */
export async function runDispatchPhase(
	runtime: LoopRuntime,
	round: number,
	_answer: EntryId | undefined,
	ctx: Context,
): Promise<void> {
	const doc = await runtime.snapshot(RouterDoc, ctx);
	const conversationId = doc?.routerConversationId;
	const cwd = doc?.cwd ?? DEFAULT_ROUTER_CWD;
	// 门控/接线缺失（老 checkpoint 迁入等防御态）：不派单照常推进。
	if (doc?.enabled !== true || conversationId === undefined) return;
	// 对账（任务 6.17，design D16 ⑤，幂等）：所有非 closed 分派对应条目仍 open 的补翻 in_progress，
	// 留痕写回 flipNote（覆盖「台账已记而翻转未落」的崩溃窗口）。对账后盘面即在途状态。
	await reconcileDispatchRecords(runtime, cwd, ctx);
	// 读本轮已提交的扫描结论（design D17）：无，或 round 不是本轮（跨轮残留）→ 不派单。
	const submission = doc.scanSubmission;
	if (submission === undefined || submission.round !== doc.round) {
		console.error(`[router] 第 ${round} 轮：router 未提交合格的扫描结论（doc 无本轮 scanSubmission），本轮不派单`);
		runtime.report(new Error(`router 第 ${round} 轮无本轮 scanSubmission（未提交或轮次不符），本轮不派单`));
		return;
	}
	const submissionItems = submission.classifications;
	// 派单候选（design D11 修订 + 任务 6.9 / 6.18）：提交参数里的 to_dispatch 已由提交工具按标准校验
	//（字段合法、全覆盖、不重复）；这里是 dispatch 相位的防御纵深——按当下盘面再守一遍（尤其提交时点
	// open、此刻已翻 in_progress 的窗口，collectDispatchCandidates 内留痕剔除）。
	const needs = submissionItems.filter((item) => item.category === "needs_dispatch");
	const inProgressFiles = collectInProgressFiles(cwd);
	const candidates = collectDispatchCandidates(round, needs, submission.toDispatch, runtime, inProgressFiles) ?? [];
	// commit 前建 worktree（任务 2.3，design D2 / D11：git IO + 超时不可入 commit 回调，Design Note §7）：
	// 将新建清单 = 无活跃分派 + 名额内（与 commit 内取用同构）；建失败已留痕，commit 内对 !ok 条目不建 owner。
	const prepared = await prepareDispatchWorktrees(candidates, doc.dispatches, MAX_ACTIVE_DISPATCHES, cwd, runtime);
	// 同一 durable commit：写分类结论 + 派单（幂等守护见内注释）。
	// 注意：commit 回调的返回值会被当作 RouterLoop 的 NextTaskState 落盘（types.ts TaskRuntime.commit
	// 「A returned state replaces the task's state」）——收集投递清单用外部数组，回调返回 undefined
	// （返回 toBrief 数组会把 task state 写成无 status 的形状，storage 拒收）。
	const toBrief: {
		file: string;
		conversationId: ConversationId;
		route: TriageRoute;
		note?: string;
		reason?: string;
		triageReason?: string;
	}[] = [];
	// 本轮新建分派的条目（commit 落定后翻 in_progress 用，design D16 ⑤；补投的既有分派不翻）
	const flipTargets: string[] = [];
	await runtime.commit(async (tx) => {
		const d = await tx.doc(RouterDoc);
		// ① 分类结论写回（每轮全量覆写；名额 / 选择不影响写回）
		d.classifications = {};
		for (const item of submissionItems) {
			// durable storage 是 strict JSON：键存在但值 undefined 会被拒——条件展开，只写有值键
			d.classifications[item.file] = {
				category: item.category,
				...(item.change !== undefined ? { change: item.change } : {}),
				...(item.note !== undefined ? { note: item.note } : {}),
				round,
			};
		}
		// ② 派单：同一 commit 内读完 d 后先数非 closed 记录得剩余名额（design D11；计数单源 activeDispatchCount，批 K 任务 10.2 ②），新建一条名额减一。
		let slots = MAX_ACTIVE_DISPATCHES - activeDispatchCount(d.dispatches);
		for (const candidate of candidates) {
			const file = candidate.file;
			const item = submissionItems.find((entry) => entry.file === file && entry.category === "needs_dispatch");
			if (item === undefined) continue;
			const existing = d.dispatches[file];
			if (existing !== undefined && existing.status !== "closed") {
				// 幂等：已有活跃分派不重派（spec「重复扫描不重派」）；closed 记录释放名额（design
				// D11），该条目再次被 router 选中时按名额重派。本轮已派条目（record.round === round）
				// 进投递清单——commit 已落而任务书未投的崩溃窗口，重放补投由同 requestId 去重兜底。
				if (existing.status === "dispatched" && existing.round === round) {
					toBrief.push({
						file,
						conversationId: existing.ownerConversationId,
						route: candidate.route,
						note: item.note,
						reason: candidate.reason,
						triageReason: candidate.triageReason,
					});
				}
				continue;
			}
			// 名额用尽：分类结论已在上方写入，不建 owner、不投任务书（design D11；收口后由 router 在
			// 后续轮次重新选择补位——同轮重放时既有同轮 dispatched 记录本身计入活跃数，名额为 0，
			// 只补投既有 owner，不产生第二个 owner）。
			if (slots <= 0) continue;
			// 建立结果缺失（防御态：两处盘面单任务串行下应一致）或建失败（已留痕）→ 不建 owner 不派
			const built = prepared.get(file);
			if (built === undefined || !built.ok) continue;
			// per-dispatch background anchor（design D1：conversation-owned + background: true，
			// 创建即落 terminal；owner 会话由它拥有，abort/idle 边界隔离，22 例同构）
			const anchor = await tx.createTask(Anchor, null, {
				ownership: { kind: "conversation" },
				conversationId,
				background: true,
			});
			const owner = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
			// owner 模型 = doc.ownerModel（缺省回落 doc.model；2026-01-02 按角色拆开——两者都由 ensureRouterSession
			// 写入，测试夹具只传 model 时保持 D9 原三层统一形态）+
			// owner instructions（任务 4.1 / 4.6：分诊 / 阶段请示义务 / 读写边界 / subagent 选用规则）。
			// AgentChange 字段语义：undefined = 不变，model 缺省安全。
			// extensions add：task-owned 会话继承拥有者会话的 agent（router 会话已 remove 回报写侧，批 R2
			// 任务 6.11 拆分：OwnerReportExtension = report_to_router，SubagentExtension = subagent 派发面）——
			// owner 是执行面，两个都要：派环节子代理 + 回报 router（design D15 ①②）。
			await configure(tx, owner.id, {
				model: d.ownerModel ?? d.model,
				instructions: OWNER_INSTRUCTIONS,
				// owner cwd = per-dispatch 检出簇根（任务 2.3，design D4：簇内相对路径与主检出口径逐字一致）
				cwd: dispatchOwnerCwd(file),
				// extensions add：task-owned 会话继承拥有者会话的 agent（router 会话已 remove 回报写侧，批 R2
				// 任务 6.11 拆分：OwnerReportExtension = report_to_router，SubagentExtension = subagent 派发面）——
				// owner 是执行面，两个都要：派环节子代理 + 回报 router（design D15 ①②）；扫描结论提交工具
				// submit_scan_result 是 router 调度面的（批 T 任务 6.18，design D17），显式 remove（继承不装）。
				extensions: { add: [SubagentExtension, OwnerReportExtension], remove: [RouterScanSubmitExtension] },
			});
			d.dispatches[file] = {
				ownerConversationId: owner.id,
				anchorTaskId: anchor,
				round,
				status: "dispatched",
				// 分诊归 router（批 R1 任务 6.9，design D15 ①）：route 与理由随 to_dispatch 带入台账
			route: candidate.route,
				...(candidate.triageReason !== undefined ? { triageReason: candidate.triageReason } : {}),
				// 请示序号跨派单延续：信号键不撞历史 memo（理由见 router-doc.ts reportSeq 注释）
				...(existing?.reportSeq !== undefined ? { reportSeq: existing.reportSeq } : {}),
				// worktrees 随分派记录同一 commit 写入（任务 2.3，design D2 / D11）；strict JSON 条件展开
				...(built.worktrees.length > 0 ? { worktrees: built.worktrees } : {}),
			};
			toBrief.push({
				file,
				conversationId: owner.id,
				route: candidate.route,
				note: item.note,
				reason: candidate.reason,
				triageReason: candidate.triageReason,
			});
			flipTargets.push(file);
			slots -= 1;
		}
		// 显式 return undefined：commit 回调的返回值会被当作 NextTaskState 落盘（见上方注释），
		// async 隐式返回 Promise<void> 不满足签名（运行时无 return 本就 undefined，零行为变更）。
		return undefined;
	}, ctx);
	// 派单即翻 in_progress（任务 6.17，design D16 ⑤）：dispatch commit 落定后对本轮新建分派写盘翻转
	//（先记台账后写盘，与 D8 同向；台账是事实源），结果留痕 flipNote；失败不抛、不阻断（条目不存在 /
	// 锁超时等以文案留痕）。翻转后条目即以 [进行中] 出现在其他会话的 backlog_list 里。
	await flipAndRecord(runtime, cwd, flipTargets, ctx);
	// ③ 投任务书（轮次 requestId，design D8）
	for (const brief of toBrief) {
		const owner = await runtime.conversation(brief.conversationId, ctx);
		if (owner === undefined) continue;
		await owner.submit(
			{
				type: "input",
				content: dispatchBrief(round, brief.file, cwd, brief.route, brief.note, brief.reason, brief.triageReason),
				requestId: `router:dispatch:${brief.file}:${round}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	}
}
