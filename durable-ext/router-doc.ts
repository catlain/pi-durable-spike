// router 状态/分派 doc 与共享常量（change durable-router-owner-worker：任务 1.2 建档，§3a 扩展；任务 3.10
// 增阶段请示信号 GateRequest 与 nextScanAt）。
// 独立成文件的原因：§3a 拆分后 router-loop.ts（常驻循环）与 router.ts（启动接线）都引用
// RouterDoc，放中间层避免 router.ts ↔ router-loop.ts 循环导入；question.ts 经 router.ts 的
// re-export 引用，既有引用路径不变。design D8：router 跨轮状态的唯一事实源。
import { fileURLToPath } from "node:url";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
	defineDoc,
	defineSignal,
	type ConversationId,
	type EntryId,
	type ModelRef,
	type TaskId,
} from "@earendil-works/pi-durable";

// 分派台账记录与请示 / 裁决 / 提交计划类型在 dispatch-record.ts（§3a 拆分，批 R1 增 route /
// triageReason / commit 字段后超行数阈值）；此处 re-export 保持既有 import 路径不变。
import type { DispatchRecord } from "./dispatch-record.ts";
// 扫描提交的落库形态在 scan-contract.ts（批 T 任务 6.18，design D17 标准单源）；纯类型导入，运行时无环
//（scan-contract.ts 只反向 import 本文件的 ClassificationCategory 类型）。
import type { ScanSubmissionRecord } from "./scan-contract.ts";
export type {
	GateRequestKind,
	GateRequestRecord,
	CommitPlanRecord,
	DispatchRecord,
} from "./dispatch-record.ts";

/** 扫描周期初值（design D3：建议 30 min 一轮）。 */
export const ROUTER_PERIOD_MS = 30 * 60 * 1000;

/**
 * 活跃分派数量上限（design D11，change durable-router-owner-worker 任务 3.7）：约束**并发**而非
 * 速率——活跃 = 分派台账中 status 非 `closed` 的记录（`dispatched` / `awaiting_gate` / `needs_user`
 * 都占名额，`closed` 释放；批 R1 任务 6.10 起 done 请示落 awaiting_gate 同样占名额——等裁决期间
 * 不扩面，design D15 ④）；名额用尽时本轮其余 needs_dispatch 条目只写分类结论、不建 owner，收口后
 * 由 router 在后续轮次重新选择补位（design D11 修订：派哪条由 router 判断，程序不排序）。
 * 初值 1（design D11：5.1 端到端验收先只起一条 owner 链路）；2026-12-31 正式运行并行实验
 * 调为 2（观察两条 owner 同时跑）。不做环境变量 / 配置项（design D11 Rejected：当前无运行期调节需求，常量改一处即可）。
 */
export const MAX_ACTIVE_DISPATCHES = 2;

/**
 * 活跃分派数（批 K 任务 10.2 ②，smell W2 清偿：计数表达式字面重复 3 处收敛单源）：非 closed 即活跃
 * （`dispatched` / `awaiting_gate` / `needs_user` / `awaiting_merge` 都占名额，`closed` 释放；口径演进史见
 * MAX_ACTIVE_DISPATCHES 注释）。纯函数，commit 内权威计数与 commit 前预演 / 回显文案共用同一实现。
 */
export function activeDispatchCount(dispatches: Readonly<Record<string, DispatchRecord>>): number {
	return Object.values(dispatches).filter((record) => record.status !== "closed").length;
}

/** 扫描事实源根目录（catlain 簇根）：从本模块位置推导——router-doc.ts 位于 durable-ext/，
 * 每个 ".." 从文件所在目录上跳一级：durable-ext/ → pi-durable-spike/ → 簇根。 */
export const DEFAULT_ROUTER_CWD = fileURLToPath(new URL("../..", import.meta.url));




/**
 * 四分类结论（spec「条目四分类」；任务 3.8 增 in_flight——无 change 指向但有迹象已有人在
 * 做，不派；design D3 / D12：程序写回，router 会话模型按 ROUTER_INSTRUCTIONS 口径判定）。
 */
export type ClassificationCategory = "resolved" | "has_change" | "in_flight" | "needs_dispatch";

/** 一条候选条目的分类结论（键 = backlog 文件名；每轮扫描全量覆写）。 */
export type ClassificationRecord = {
	category: ClassificationCategory;
	/** category === "has_change" 时：对应的活跃 openspec change 名。 */
	change?: string;
	/** 一句话判定理由（供复核）。 */
	note?: string;
	/** 得出该结论的轮次。 */
	round: number;
};

/** router 状态 / 分派 doc：session 级单例；router 跨轮状态的唯一事实源（design D8 / D10）。 */
export const RouterDoc = defineDoc<{
	/** router 顶层会话（任务 1.3 启动期写入）。 */
	routerConversationId?: ConversationId;
	/** router 常驻任务（任务 1.3 启动期写入）。 */
	routerTaskId?: TaskId;
	/** 扫描事实源根目录（任务 3.2 创建期写入；缺省读 DEFAULT_ROUTER_CWD）。 */
	cwd?: string;
	/**
	 * 常驻循环是否向 router 会话提交「扫一轮」input（任务 3.1）。缺省 false：未启用时 scan phase
	 * 维持骨架行为（只提交 sleeping、不碰对话）——不耗宿主/测试的模型应答队列；真实宿主
	 * （workbench.ts）经 ensureRouterSession({ autoStart: true }) 显式启用。
	 */
	enabled?: boolean;
	/** 全局轮次计数。 */
	round: number;
	/**
	 * 下一轮周期扫描时刻（durable 时钟 ms；任务 3.10，design D13 ④）：经请示 / 答复信号提前唤醒的轮转
	 * 回睡到 max(now, nextScanAt)，周期不被请示打乱。缺省 = 尚未排过周期（首轮照常扫描）。
	 */
	nextScanAt?: number;
	/** router 会话与 Router 派的审查子代理的模型（design D9 原三层统一；ensureRouterSession 写入）。 */
	model?: ModelRef;
	/** owner（Worker）会话的模型（2026-01-02 按角色拆开）；缺省回落 model（测试夹具与老 doc 兼容）。 */
	ownerModel?: ModelRef;
	/** 本轮四分类结论（键 = backlog 文件名，每轮全量覆写；任务 3.3 写回落点，design D3 / D12）。 */
	classifications: Record<string, ClassificationRecord>;
	/**
	 * 合并后归档直推开关（change durable-router-pr-gate 任务 1.3，design D9）：缺省 false——归档产物
	 * push 归档分支 + 提归档 PR（对齐 release-please「后续 PR」模式）；开 = 归档分支直推默认分支
	 * （bypass 反模式，需用户接受 bypass 才开；push 被分支保护拦截即按归档失败留痕投回 router）。
	 */
	archiveDirect?: boolean;
	/**
	 * PR 自动审查合并开关（change durable-pr-review-gate 任务 1.1，design D6）：缺省开——全部消费点读
	 * `doc?.autoMerge !== false`（键缺失 = 开，与「无人值守」主路径意图一致）；关 = 审查相位不触发，
	 * OPEN PR 保持 awaiting_merge 等人合并（回到人工审合现状）。写入入口 = HTTP 端点
	 * `POST /api/router/auto-merge { enabled }`（实现归后续批次；archiveDirect 缺省关是因它是 bypass
	 * 反模式，autoMerge 是主路径、性质不同，故缺省值相反）。
	 */
	autoMerge?: boolean;
	/**
	 * 本轮已提交的扫描结论（批 T 任务 6.18，design D17）：router 会话经 submit_scan_result 工具提交、
	 * 程序内按标准校验合格后写入；dispatch 相位只读它、不再解析会话回答文本。round = 提交时的 doc.round
	 * （与本轮 checkpoint 轮次一致），submittedAt = 提交时刻（durable 时钟）。每轮提交覆写；缺省 = 本轮
	 * 尚无合格提交（dispatch 相位不派单，留痕后照常推进）。
	 */
	scanSubmission?: ScanSubmissionRecord;
	dispatches: Record<string, DispatchRecord>;
}>({
	kind: "workbench.router",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ round: 0, classifications: {}, dispatches: {} }),
});

/**
 * RouterLoop 状态：phase 循环 scan → dispatch → gate → sleeping，round 为全局轮次计数（任务 3.1；
 * 任务 3.10 修订：watch → gate）。定义在本文件（共享层）：router-dispatch.ts / router-gate.ts 的 phase
 * 实现函数也引用它，放中间层避免与 router-loop.ts 构成 import 环。dispatch.answer = scan 轮 run 回答
 * 条目 id（任务 3.3 解析输入；旧 checkpoint 无此字段 = 无回答）。gate.early / sleeping.early =
 * 提前唤醒的轮转（design D13 ④：回睡取 max(now, nextScanAt)，不走周期扫描）。watch 仅为老
 * checkpoint 迁入保留（批 F / G 的定时复核相位已删，handler 只推进到 gate）。
 */
export type RouterLoopState =
	| { phase: "scan"; round: number }
	| { phase: "dispatch"; round: number; answer?: EntryId }
	| { phase: "gate"; round: number; early?: boolean; again?: boolean }
	| { phase: "sleeping"; round: number; early?: boolean; again?: boolean }
	| { phase: "watch"; round: number };

/**
 * 阶段请示信号（design D13）：owner 侧 report_to_router 在写分派 doc 的同一 commit 内经 tx.signal()
 * 投递，唤醒 sleeping 的 router 常驻任务（sleeping.signals 预接每条未收口分派「下一次请示」的键）。
 * 信号只负责唤醒，裁决以状态 doc 为据（design D8：doc 是唯一事实源）。
 */
export const GateRequest = defineSignal({
	name: "workbench.gate-request",
	version: 1,
	schema: obj({ file: str(), seq: str() }),
});

/**
 * PR 对账提前唤醒信号（change durable-router-pr-gate 任务 1.3，design D7）：审查会话在 GitHub 合并 PR
 * 后经 HTTP 端点 POST /api/pr-check 投递（端点接线归批 C §6），唤醒 sleeping 的 router 常驻任务，
 * gate 相位开头先对账 awaiting_merge 分派的 PR 状态（低频轮询兜底不变）。负载只带投递方备注
 * （对账以 DispatchRecord.prs[] 为据，信号只负责唤醒，design D8 同款口径）。
 */
export const PrCheck = defineSignal({
	name: "workbench.pr-check",
	version: 1,
	schema: obj({ note: opt(str()) }),
});

/**
 * router 常驻任务 sleeping 信号键的代数后缀（design D4 ② / D13 ②）：durable 的 sleeping signals 是带截止
 * 时间的等待槽位而非常驻订阅——到点唤醒时未等到值的键被标记 expired（再投递返回 closed、再列被
 * checkSleep 拒绝而任务 fault；signals.ts sleepWake / deliverSignal）。所以每次入睡都用全新键：业务键 +
 * 本次 sleeping 的轮次（= 同 commit 写入的 doc.round）；投递方按 doc.round 现取代数。
 */
export function wakeKey(key: string, round: number): string {
	return `${key}@${round}`;
}

/** GateRequest 的信号键：`<backlogFile>#<seq>`（每次请示唯一，序号跨派单调延）+ 代数后缀（wakeKey）。 */
export function gateRequestKey(file: string, seq: number, round: number): string {
	return wakeKey(`${file}#${seq}`, round);
}

/** PrCheck 的信号键：`pr-check` + 代数后缀（wakeKey）——同 Answer / GateRequest 键理（design D7）。 */
export function prCheckKey(round: number): string {
	return wakeKey("pr-check", round);
}
