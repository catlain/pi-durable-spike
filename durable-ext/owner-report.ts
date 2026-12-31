// owner 阶段请示与回报工具（change durable-router-owner-worker §4a：任务 4.1 回报写侧；任务 4.6 修订为四形态
// + 阶段请示，design D6 / D8 / D13；批 R1 任务 6.10 改 done 语义，design D15 ④）。
// - 四形态全部是请示：done（完成——kind: "done" 的完成检查请示，router 核对产物 approve 后程序提交
//   到 worktree 分支并提 PR，等用户合并后收口核销）/ stage_done（阶段完成，请示能否进下一阶段）/ blocked（阻塞，请 router 给处置意见）/
//   needs_user（owner 判不了，请 router 裁决——router 判不了才由 router 问用户；owner 不越过 router 直接问用户）。
// - 四者同一处理：分派置 awaiting_gate（记请示类型 / 阶段 / 摘要 / 产物 / 问题，reportSeq 递增），并在同一 commit
//   内经 tx.signal() 向 router 常驻任务投 GateRequest（key `<file>#<seq>@<round>`：序号跨派单调延，代数 =
//   doc.round 现取——router 每次入睡换新键，见 router-doc.ts wakeKey；design D13：信号只负责唤醒，裁决由
//   gate 相位应答；不再向 router 会话投 followUp 提示）。Tx.signal 读任务表，须在本 commit 首次表写之前调用
//   （transaction.d.ts）——先取 Draft 算 seq、投信号，再改分派记录（doc 写不是表写）。
// - 分派 doc 是唯一事实源（design D8）：信号结果非 delivered（未接线 / duplicate / closed）时 doc 状态照写，
//   周期轮转的 gate 相位仍会读到 awaiting_gate。
// - 工具在 owner 会话执行：分派记录按 api.conversationId 反查（单条目单 owner，防越权写他条目）。
import { arr, obj, oneOf, opt, str, type Schema } from "@earendil-works/pi-schema";
import { defineTool, type SignalResult } from "@earendil-works/pi-durable";
import { GateRequest, RouterDoc, gateRequestKey } from "./router-doc.ts";

/** 四形态标签（工具返回文本用）。 */
const STATUS_LABEL = {
	done: "done（完成）",
	stage_done: "stage_done（阶段完成请示）",
	blocked: "blocked（阻塞请示）",
	needs_user: "needs_user（裁决请示）",
} as const;

/**
 * owner 阶段请示与回报（任务 4.1 / 4.6；批 R1 任务 6.10 done 为请示，design D15 ④）：owner 每完成一个阶段、
 * 遇到阻塞、遇到自己判不了的事、事项全部完成都经本工具请示 router（design D6 请示义务）。
 * closed 终态拒绝回报；其余状态接受任一形态（同一请示竞态窗口重复写幂等）。
 * replay: "unsafe"：重放会让 reportSeq 再递增并多投一次唤醒信号；中断后模型重调即可（doc 写以最新一次为准）。
 */
export const reportToRouter = defineTool<
	Schema<{
		status: "done" | "stage_done" | "blocked" | "needs_user";
		summary: string;
		stage?: "explore" | "propose" | "apply";
		artifacts?: string[];
		question?: string;
	}>,
	never,
	never
>({
	name: "report_to_router",
	description:
		"向 router 请示或回报当前条目的进展（唯一通道；调用后立即结束本轮，等 router 的裁决作为新输入到达）。status: stage_done=某阶段已完成、请示能否进入下一阶段（必填 stage，只接受 propose/apply——explore 不设门不请示；summary 写做了什么；artifacts 列阶段产物绝对路径，含 change 目录路径——router 据此运行阶段命令）；blocked=遇到阻塞、请 router 给处置意见（stage 可为 explore/propose/apply；question 写清卡在哪）；needs_user=你按四大原则判不了或与既往决策冲突、请 router 裁决（stage 同 blocked；question 写清问题与候选方向；router 判不了才会去问用户，你不要直接问用户）；done=事项全部完成（快速修复落地或变更归档完成）——作为完成检查请示，router 会核对产物，approve 后程序提交到 worktree 分支并提 PR，等用户在 GitHub 合并，合并后程序收口核销；reject 则理由投回你。调用后不要自行进入下一阶段。",
	parameters: obj({
		status: oneOf(["done", "stage_done", "blocked", "needs_user"]),
		summary: str(),
		stage: opt(oneOf(["explore", "propose", "apply"])),
		artifacts: opt(arr(str())),
		question: opt(str()),
	}),
	replay: "unsafe",
	async execute(args, api, ctx) {
		const routerDoc = await api.snapshot(RouterDoc, ctx);
		// 反查本会话的分派记录（单条目单 owner：owner 只写自己的记录，程序侧防线）
		const found = Object.entries(routerDoc?.dispatches ?? {}).find(
			([, record]) => record.ownerConversationId === api.conversationId,
		);
		if (found === undefined) {
			return { output: [{ type: "text", text: "回报被拒绝：本会话不在分派台账中（无对应分派记录）。" }] };
		}
		const [file] = found;
		const stage = args.stage ?? "";
		const artifacts = args.artifacts ?? [];
		const question = args.question ?? "";
		if (args.status === "stage_done" && stage === "") {
			return {
				output: [
					{ type: "text", text: "请示被拒绝：status = stage_done 时必须填 stage（propose / apply）。" },
				],
			};
		}
		if (args.status === "stage_done" && stage === "explore") {
			return {
				output: [
					{
						type: "text",
						text: "请示被拒绝：stage_done 不接受 stage = explore——explore 不设门，完成直接进入 propose；explore 期间阻塞 / 判不了以 stage = explore 发 blocked / needs_user。",
					},
				],
			};
		}
		let signalResult: SignalResult | undefined;
		// line 内拒因带出（同 signalResult 外部变量先例）：closed 是终态（gate 收口后不再接受回报）；
		// awaiting_merge 等 PR 合并不再收 owner 请示驱动（design D6，PR 对账归 gate 相位），两者都拒收
		let rejectReason: string | undefined;
		const committed = await api.commit(
			async (tx) => {
				const doc = await tx.doc(RouterDoc);
				const record = doc.dispatches[file];
				// line 内复核：closed 是终态（gate 收口后不再接受回报）；awaiting_merge 不再收 owner 请示（design D6）
				if (record === undefined) return undefined;
				if (record.status === "closed") {
					rejectReason = "已收口（closed），终态不再接受回报";
					return undefined;
				}
				if (record.status === "awaiting_merge") {
					rejectReason = "提交已落分支、PR 已提，正在等用户在 GitHub 审查与合并（awaiting_merge）——该阶段不再接受 owner 请示，PR 状态对账由 router 在 gate 相位推进，请等待 router 的下一份输入";
					return undefined;
				}
				const seq = (record.reportSeq ?? 0) + 1;
				// 先投唤醒信号（读任务表：须在本 commit 首次表写之前），再改分派记录（doc 写不算表写）
				if (doc.routerTaskId !== undefined) {
					signalResult = await tx.signal(
						doc.routerTaskId,
						GateRequest,
						gateRequestKey(file, seq, doc.round ?? 0),
						{
							file,
							seq: String(seq),
						},
					);
				}
				record.reportSeq = seq;
				record.note = args.summary;
				// 四形态同一处理（批 R1 任务 6.10，design D15 ④）：done 也是请示——分派 awaiting_gate、
				// gate 记 kind（done 完成检查由 router-done-gate.ts 裁决 + 提交 + 收口）
				record.status = "awaiting_gate";
				record.gate = {
					kind: args.status,
					summary: args.summary,
					...(stage !== "" ? { stage } : {}),
					...(artifacts.length > 0 ? { artifacts } : {}),
					...(question !== "" ? { question } : {}),
				};
				return { seq, status: record.status };
			},
			ctx,
		);
		if (committed === undefined) {
			return { output: [{ type: "text", text: `回报被拒绝：条目 ${file} 的分派${rejectReason ?? "不存在或不在可回报状态"}。` }] };
		}
		const signalNote =
			signalResult === undefined
				? "router 常驻任务未接线：请示已记入状态 doc，等 router 下一轮处理。"
				: "router 常驻任务已唤醒或正在运行：请示已记入状态 doc，裁决到达后会以新输入唤醒你。";
		if (args.status === "done") {
			return {
				output: [
					{
						type: "text",
						text: `已请示完成检查：条目 ${file} → done（请示 #${committed.seq}）。${signalNote}router 将核对产物：approve 后程序提交到 worktree 分支并提 PR，等用户在 GitHub 合并，合并后程序收口核销；reject 则理由投回你。请立即结束本轮：不要自行做后续动作，不要轮询等待，也不要直接向用户提问。`,
					},
				],
			};
		}
		return {
			output: [
				{
					type: "text",
					text: `已请示 router：条目 ${file} → ${STATUS_LABEL[args.status]}${stage === "" ? "" : `（${stage}）`}，请示 #${committed.seq}。${signalNote}裁决到达后会以新输入唤醒你。请立即结束本轮：不要自行进入下一阶段，不要轮询等待，也不要直接向用户提问。`,
				},
			],
		};
	},
});
