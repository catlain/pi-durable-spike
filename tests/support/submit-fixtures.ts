// 扫描提交测试夹具（批 T 任务 6.18，design D17；从 router-submit.test.ts 拆出，shepherd 行数阈值：
// validateScanSubmission 逐规则与 submit_scan_result 工具集成两个测试文件共用）。
/** 校验上下文工厂：scanFiles / inProgressFiles 由测试给定，round 缺省 1。 */
export const ctxOf = (scanFiles: readonly string[], inProgress: readonly string[] = [], round = 1) => ({
	round,
	scanFiles: new Set(scanFiles),
	inProgressFiles: new Set(inProgress),
});

/** 一份合格提交（对 [a.md, b.md, c.md] 清单；b 归 in_flight，c 派单；字段形态 = submit_scan_result 参数）。 */
export const GOOD = {
	round: 1,
	classifications: [
		{ file: "a.md", category: "resolved", note: "已由其他工作覆盖" },
		{ file: "b.md", category: "in_flight", note: "有会话正在推进" },
		{ file: "c.md", category: "needs_dispatch", note: "无人认领" },
	],
	to_dispatch: [{ file: "c.md", reason: "开工条件齐备", route: "change", triage_reason: "涉及多文件协调" }],
};
