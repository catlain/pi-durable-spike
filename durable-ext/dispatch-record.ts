// 分派台账记录与请示 / 裁决 / 提交计划的类型（change durable-router-owner-worker §3a：从 router-doc.ts
// 拆出，shepherd 200 行阈值——6.9 / 6.10 增 route / triageReason / commit 字段后 router-doc.ts 超限）。
// router-doc.ts re-export 本文件的类型，既有 import 路径（gate-input.ts / owner-report.ts 等）不变。
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
// 一次裁决的提交结果类型在 gate-contract.ts（批 T 任务 6.20，design D17 标准单源）；纯类型导入，运行时无环
//（gate-contract.ts 只反向 import 本文件的 DispatchRecord 类型）。
import type { Ruling } from "./gate-contract.ts";

/**
 * 请示类型（owner 侧 report_to_router 写侧；design D6 / D8 / D13；批 R1 任务 6.10 增 done——D15 ④：
 * done 不再是分派状态，而是 kind: "done" 的请示，router 检查产物 approve 后程序才提交 + 收口）。
 */
export type GateRequestKind = "stage_done" | "blocked" | "needs_user" | "done";

/** 一次待裁决的请示（分派置 awaiting_gate 期间有效；裁决后保留作审计轨迹，下次请示覆写）。 */
export type GateRequestRecord = {
	kind: GateRequestKind;
	/** 阶段名（stage_done 必填且只接受 propose / apply——explore 不设门不请示（Round 3 F7/F8，工具写侧拒绝）；
	 *  blocked / needs_user 的 stage 可为 explore / propose / apply。review / verify / archive 归 router 侧。）。 */
	stage?: string;
	/** owner 的一句话摘要。 */
	summary?: string;
	/** 阶段产物路径清单（router 裁决前核对产物的入口，design D6「以产物为据」）。 */
	artifacts?: string[];
	/** owner 附带的问题（blocked / needs_user 时）。 */
	question?: string;
};

/**
 * 提交计划与执行留痕（批 R1 任务 6.10，design D15 ⑤）：done 检查的 approve 附 `commit: { files, message }`
 * （router 会话裁决时给出，只列本条目产物、排除他方在途改动），程序（gate 相位）按文件所在仓执行
 * `git add <pathspec>` + `git commit -F <msg>`（经提交守卫、不 push）；失败 / 守卫拦截时计划与输出留痕于此。
 */
export type CommitPlanRecord = {
	/** 提交计划里的文件绝对路径（pathspec，合法性由程序校验：绝对路径、无 .. 穿越、在允许根之下）。 */
	files: string[];
	/** 提交说明（git commit -F 的 message）。 */
	message: string;
	/** 执行结果留痕（成功仓清单 / 失败原因 / 守卫与 git 输出摘要）。 */
	result?: string;
	/** 执行所在轮次。 */
	round?: number;
};

/**
 * 一个分派名下的 worktree 检出记录（change durable-router-pr-gate 任务 1.2，design D2）：派单建检出
 * 后写回，收口清理（removeDispatchWorktrees）逐仓消费；strict JSON 下无值的键不写。
 */
export type WorktreeRecord = {
	/** 检出对应的仓根（主检出侧：外层仓 ~/.pi/agent / 岛仓 <簇根>/<岛名>；git fetch / branch -D 在此执行）。 */
	repoRoot: string;
	/** worktree 检出路径（外层仓 = dispatchWorktreeRoot；岛仓 = dispatchClusterRoot 下同构挂载）。 */
	path: string;
	/** 检出上的工作分支（workbench/<dispatch-id>-<仓短名>）。 */
	branch: string;
	/**
	 * node_modules junction 是否已建（任务 2.1，审查 M7）：岛仓检出建联接复用主检出依赖——true = 已建，
	 * false = 建失败（提交时据此注入 SKIP_TESTS=1，批 C 消费）；外层仓不建联接，键不写（缺省 = 不适用）。
	 */
	nodeModulesLinked?: boolean;
	/** junction 建失败的原因留痕（nodeModulesLinked === false 时写；联接成功 / 不适用时不写）。 */
	junctionNote?: string;
	/** _sdk-link junction 是否已建（任务 2.2，design D10）：true = 已建/复用；false = 建失败（基建缺口留痕重试口径，批 C 消费）；不写 = 不适用。 */
	sdkLinkLinked?: boolean;
	/** _sdk-link 联接建失败原因留痕（sdkLinkLinked === false 时写；成功 / 不适用时不写）。 */
	sdkLinkNote?: string;
	/** .pi/backlog/ 镜像是否已复制（change dispatch-worktree-backlog-mirror，design D4）：true = 已复制；false = 复制失败；不写 = 不适用（岛仓）/ 无可镜像（主检出无 .pi/backlog/）。 */
	backlogMirrored?: boolean;
	/** backlog 镜像复制失败原因留痕（backlogMirrored === false 时写；成功 / 不适用时不写）。 */
	backlogMirrorNote?: string;
};

/**
 * 一个分派名下的一张 PR（change durable-router-pr-gate 任务 1.2，design D6 / D9）：提 PR 后写回
 * DispatchRecord.prs[]，PR 状态对账（gate 相位轮询 / pr-check 提前唤醒）在此记录上推进三态。
 */
export type PrRecord = {
	/** 仓短名（design D2：外层仓 agent / 岛仓岛目录名；PR 清单展示与打回重置定位用）。 */
	repo: string;
	/** 仓根（主检出侧，对账时的 git 操作锚点）。 */
	repoRoot: string;
	/** PR 的 head 分支（workbench/<dispatch-id>-<仓短名>）。 */
	branch: string;
	/** PR 所属阶段：work = 工作 PR（提交产物）；archive = 归档 PR（合并后归档产物，design D9）。 */
	phase: "work" | "archive";
	/** PR 编号（gh pr create 成功后回填；未创建成功不写）。 */
	number?: number;
	/** PR URL（gh pr create 成功后回填；gh pr view / edit 的定位键）。 */
	url?: string;
	/** PR 当前状态（对账推进：open → merged / closed）。 */
	state: "open" | "merged" | "closed";
	/** 合并时刻（ISO 8601 字符串，gh pr view --json mergedAt 原样；merged 时写）。 */
	mergedAt?: string;
	/** 合并提交 SHA（gh pr view --json mergeCommit 原样；merged 时写，D13 台账登记用）。 */
	mergeCommit?: string;
	/**
	 * 冲突留痕（change router-pr-conflict-reconcile 任务 1.2，design D3）：对账拿到 `mergeable === "CONFLICTING"`
	 * 时写 `conflict: true`，不再冲突 / 转 merged 或 closed 时删掉该键（strict JSON 条件展开——无值不写键）。
	 * 本字段同时承担「已告知冲突」的去重记忆：写回前各 PR 上 `conflict === true` 的 URL 集合 = 上轮已告知集合，
	 * 与本轮 CONFLICTING 集合比较，集合变化（新标上冲突 / 已告知的 URL 不再冲突）才投递告知（不给每轮重发留痕）。
	 */
	conflict?: true;
	/**
	 * 审查痕迹（change durable-pr-review-gate 任务 1.1，design D3）：PR 审查相位结算后写回。
	 * verdict 枚举语义：approve = 无 Critical 可自动合并（裁决产物）；reject = 含 Critical 打回关闭
	 * （裁决产物）；manual = 程序侧标记留人——涉 scripts/git-guard/** / docs/agent/adr/ 或未定义门禁
	 * 的仓（非裁决产物，不参与后续处置判定）。gate = 门禁结果摘要（门禁红时记失败摘要）；
	 * reportPath = 审查报告持久路径（~/.pi/durable/pr-reviews/ 下，Critical / Warning 全文在报告里
	 * 承载）；at = 结算时刻（durable 时钟 ms）。与 conflict? 同构——strict JSON 条件展开、无值不写键
	 * （键存在值 undefined 会被 durable storage 拒收）；对账写回 PR 转 merged / closed 时删键
	 * （与 conflict 清键同段同 commit）。
	 */
	review?: {
		verdict: "approve" | "reject" | "manual";
		/** 门禁结果摘要（门禁红时失败摘要；绿 / 未跑不写）。 */
		gate?: string;
		/** 审查报告持久路径（报告全文承载 Critical / Warning 明细）。 */
		reportPath?: string;
		/** 结算时刻（durable 时钟 ms）。 */
		at: number;
	};
	/**
	 * 留痕（批 F §5.3，design D9）：archiveDirect 直推成功视同归档 PR merged 时写（url 可空）；
	 * 归档 PR 记录不写（与其他 PrRecord 同构）。
	 */
	note?: string;
};

/** 分派台账记录（design D8：dispatches: Record<backlogFile, …>，键 = backlog 文件名）。 */
export type DispatchRecord = {
	ownerConversationId: ConversationId;
	anchorTaskId: TaskId;
	/** 派单时轮次（requestId `router:dispatch:<backlogFile>:<round>` 的代数，§3.3）。 */
	round: number;
	/**
	 * 分派状态取值域（批 R1 任务 6.10 修订，design D15 ④：`done` 退役——owner 的完成回报是请示，
	 * 落 awaiting_gate，router 检查 approve + 程序提交后才 closed；change durable-router-pr-gate
	 * 任务 1.2 增第五值 awaiting_merge，design D6）：
	 * - `dispatched`：已派单、owner 进行中（router 派单时写入；裁决 / 答复转交后回到此态）。
	 * - `awaiting_gate`：owner 已请示（stage_done / blocked / needs_user / done），等 router 裁决（design D6 / D13 / D15）。
	 * - `needs_user`：router 裁决 ask_user，待用户答复（答复经 router-relay 转交 owner 后回 dispatched）。
	 * - `awaiting_merge`：提交已落分支、PR 已提，等用户在 GitHub 审查与合并（design D6）：占活跃名额
	 *   （非 closed 即活跃）、不进 gate 请示裁决（gate 相位筛 awaiting_gate，天然不命中）、不再收 owner
	 *   请示驱动（owner-report.ts 写侧拒收、sleeping signals 不预接其请示键）；全部 PR merged 后收口，
	 *   PR closed 未合并打回 dispatched。
	 * - `closed`：分派已收口（释放名额；记录保留供复核，不计入活跃分派集）。
	 */
	status: "dispatched" | "awaiting_gate" | "needs_user" | "awaiting_merge" | "closed";
	/** 分诊 route（批 R1 任务 6.9，design D15 ①：分诊归 router——派单时由 to_dispatch 带入）。 */
	route?: "quick_fix" | "change";
	/** 分诊理由（与 route 同源于 to_dispatch.triage_reason；owner 认为判错经 needs_user 请改判）。 */
	triageReason?: string;
	/** 待答映射：router 问用户落盘的问题 id（答复经 router-relay 转交 owner 的依据）。 */
	questionId?: string;
	/**
	 * 请示序号（owner 写侧按 reportSeq + 1 递增，跨派单调延——条目收口后重派不归零）：GateRequest 信号 key
	 * `<backlogFile>#<seq>` 与裁决投递 requestId `router:ruling:<backlogFile>:<seq>` 的唯一性来源（多次请示 /
	 * 多次派单不碰撞，design D13）。
	 */
	reportSeq?: number;
	/**
	 * 最近一次已交给 router 会话裁决的请示序号（成败都记）：sleeping signals 不再列该请示的键——裁决回答
	 * 缺块 / 非法时不因残留的信号 memo 立即重唤（重试留给下一周期轮转或该条目的新请示，design D13 ③）。
	 */
	gateAttemptedSeq?: number;
	/** 最近一次请示（awaiting_gate 期间待裁决；裁决后保留作审计轨迹）。 */
	gate?: GateRequestRecord;
	/**
	 * router 经 submit_ruling 提交、工具内校验合格的待处置裁决（批 T 任务 6.20，design D17：程序不解析
	 * 会话回答文本，gate / done / stage 相位只读本字段）。seq / round 锚定请示（跨请示 / 跨轮即拒绝消费），
	 * 三分支处置完成后在同一 commit 清空（防陈旧裁决被重放）；裁决理由处置时写进 note 留痕。
	 */
	ruling?: Ruling;
	/** 最近一次提交计划与执行留痕（done 检查 approve 后写入；失败时含失败输出，design D15 ⑤）。 */
	commit?: CommitPlanRecord;
	/** 本分派的 worktree 检出记录（任务 2.1 建成后写回；清理成功后清空——批 C 收口接线，design D11）。 */
	worktrees?: WorktreeRecord[];
	/** 本分派已提的 PR 清单（任务 3.2 写回、批 C；打回重置时旧记录以 note 留痕后清空，design D6）。 */
	prs?: PrRecord[];
	/** 收口清理留痕（任务 2.2：removeDispatchWorktrees 失败原因；清理失败不阻断收口、下一轮重试，design D11）。 */
	cleanupNote?: string;
	/** 最近一次回报摘要 / 裁决理由。 */
	note?: string;
	/**
	 * 收口时核销对应挂账条目的结果留痕（批 O：「项目层：已核销——…」/「核销失败——…」；5.1 run4 实证条目
	 * 无人负责关闭）。不覆盖 note（owner 的回报摘要仍可复核）。
	 */
	closeNote?: string;
	/**
	 * 派单即翻 in_progress 的结果留痕（批 T 任务 6.17，design D16 ⑤：「项目层：已翻 in_progress」/
	 * 「翻 in_progress 失败——…」）。翻转失败不抛、不阻断派单，只在此留痕；strict JSON 下只在有值时写。
	 */
	flipNote?: string;
	/**
	 * 最近一次从请示产物里提取到的 change 名（run5 缺口修复，挂账 20261231-121143-51）：之后请示的产物清单未含
	 * change 目录路径时回退用它（stage-command-input.ts changeNameOf）——run5 实证用户答复转交后 owner 重新请示的
	 * artifacts 为空，提取不到又无通知，分派永久卡 awaiting_gate。首次提取成功即写入（rememberChangeName）。
	 */
	changeName?: string;
};
