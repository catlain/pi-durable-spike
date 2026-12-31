// Pi Durable 扩展：pi-backlog 五件工具（backlog_add / list / edit / close / delete）
// 执行层照搬 pi-backlog（esbuild 打包成 backlog-engine.js），只换壳：pi.registerTool → durable defineTool
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, oneOf, str } from "@earendil-works/pi-schema";
import { executeAdd, executeClose, executeDelete, executeEdit, executeList } from "./backlog-engine.js";
import { cwdOf, toDurable, type PiResult } from "./shared.ts";

const scopeField = opt(
	oneOf(["global", "project"] as const, {
		description:
			"层级：global=全局 ~/.pi/agent/backlog/（跨项目事项），project={cwd}/.pi/backlog/（缺省，项目内事项）",
	}),
);

export const BacklogTools = defineExtension({
	name: "backlog",
	tools: [
		defineTool({
			name: "backlog_add",
			description:
				"把一件「欠着的事 / 讨论分叉出的候选方向」落盘挂账（跨会话可召回）。四字段：是什么（一句话，必填）、" +
				"到哪了（讨论进展，必填 ≥80 字符）、涉及（锚点 ≥1 且至少 1 个落到文件/文档，必填——它是回归点取证唯一入口）、" +
				"边界（不做项，可选）。目录不存在自动创建；文件名自动生成并在结果中返回。" +
				"全局挂账（跨项目）用 scope=global，项目内用 scope=project（缺省）。",
			parameters: obj({
				what: str({ minLength: 1, description: "是什么：一句话描述欠着的事（必填非空）" }),
				progress: str({
					minLength: 1,
					description:
						"到哪了（必填，≥80 字符）：当前讨论进展——写到后续会话能直接接手：已有观点 / 倾向 / " +
						"卡在哪 / 下一步；可空行分段，分段原样保存。范例——" +
						"好：「倾向方案 A（构建链不支持 B）；已复现 Z 场景失败；下一步改 X 后复测；回滚看 build log 第三步」" +
						"（要素齐全的紧凑形态）；" +
						"坏：「讨论中」「还没想好」（字段名复读或一句话无上下文，后续会话接不了手）；" +
						"边界（80 字符最小合格）：「为什么没修：非本 change 引入｜怎么修：删赋值行｜怎么算修好：全量绿 + tsc 0」",
				}),
				anchors: str({
					minLength: 1,
					description:
						"涉及：锚点 ≥1，分号分隔——至少 1 个锚点须落到文件或文档（文件:行 / ADR / change / 文档路径），" +
						"如 pi-backlog/lib/write-lock.ts L21；.pi/smell/scan-code-20261228-181022.md 发现 1。" +
						"不得只有会话 ID / change 名 / 内部编号（「seq133；池 L14」这类死链）；" +
						"不得指向其他 backlog 条目文件——锚点须指向证据本身（文件 / 文档 / commit / 会话记录），不指向条目的转述",
				}),
				boundary: opt(str({ description: "边界：明确不做的部分（可选）" })),
				scope: scopeField,
			}),
			async execute(args, api) {
				return toDurable(executeAdd(args as never, cwdOf(api)));
			},
		}),
		defineTool({
			name: "backlog_list",
			description:
				// description 与 status 参数 description 逐字取 pi-backlog/lib/register-tools.ts HEAD（任务 6.17，design D16 ③）
				"列出挂账条目。默认列 open 条目（含 in_progress，带 [进行中 · 时间] 标注）；" +
				"status=open|available|in_progress|closed|all 与层级 scope=global|project|all 过滤。" +
				"挑没人跟进的任务用 status=available（open 且未进行中）；看谁在途用 status=in_progress。" +
				"按主题找相关条目（「跟 X 有关的」）也先用缺省 open——all 的条目数为 open 的 2 倍以上、输出易被截断，" +
				"仅用户明确要含已关闭条目时才传 all / closed。" +
				"进行中条目的时间是条目文件最后修改时间（翻转 / 补写都会刷新）：长期未动的 in_progress 大概率是接手会话已死，" +
				"经 backlog_edit status=open 退回或向用户报告。" +
				"召回时机：开工前主动查一次 open 条目（含开工前的新会话与 opsx 汇点：propose 影响面判定后、" +
				"verify 落盘、archive 兜底核对）；closed 条目考古用 status=closed 显式查。" +
				"输出含条目文件名（身份）与「涉及」锚点——按锚点窄查（session_analyze sessionId=<前缀> grep=<定位词>）或派 explorer 宽查。",
			parameters: obj({
				scope: opt(
					oneOf(["global", "project", "all"] as const, {
						description: "层级过滤：global / project / all（缺省 all，两级都列并标注层级）",
					}),
				),
				status: opt(
					oneOf(["open", "available", "in_progress", "closed", "all"] as const, {
						description:
							"状态过滤：open（缺省——日常查阅与按主题检索都用它；含 in_progress，带 [进行中 · 时间] 标注）/ " +
							"available（open 且未进行中——挑没人跟进的任务）/ in_progress（只看在途）/ " +
							"closed（考古）/ all（仅用户明确要含已关闭条目时才传：条目数为 open 的 2 倍以上、输出易被截断）",
					}),
				),
			}),
			async execute(args, api) {
				return toDurable(executeList(args as never, cwdOf(api)));
			},
		}),
		defineTool({
			name: "backlog_edit",
			description:
				// description 与 status 参数 description 逐字取 pi-backlog/lib/register-tools.ts HEAD（任务 6.17，design D16 ③）
				"修改既有挂账条目（fileName 定位，backlog_list 可查）。传了的字段才修改；" +
				"可选字段（边界）传空白串即清除该字段；必填字段（到哪了）传空白串将被拒绝（条目保持原值不变）。" +
				"修改后仍须满足最小校验（是什么非空 + 涉及 ≥1 锚点 + 到哪了非空）。" +
				"状态翻转：status 参数仅 open ↔ in_progress 互转（closed 不可经此 reopen）——" +
				"承接一条挂账、方案已定进编码前 → in_progress，其他会话据此不再重复跟进；" +
				"接手方放弃或确认为僵尸在途 → open 退回；处置完毕 backlog_close 核销。",
			parameters: obj({
				fileName: str({ minLength: 1, description: "条目文件名（backlog_list 返回的身份名，含 .md 后缀）" }),
				scope: scopeField,
				what: opt(str({ description: "新的「是什么」（可选，传了才改）" })),
				progress: opt(
					str({
						description:
							"新的「到哪了」（传了才改；整字段替换而非追加——补写须传原文 + 追加全文；可空行分段，分段原样保存；传空白串将被拒绝——到哪了为必填项，不可清除）",
					}),
				),
				anchors: opt(str({ description: "新的「涉及」锚点组（可选，整组替换）" })),
				boundary: opt(str({ description: "新的「边界」（可选；传空白串=清除该字段）" })),
				status: opt(
					oneOf(["open", "in_progress"] as const, {
						description:
							"状态翻转（传了才改）：in_progress = 承接了这条挂账、方案已定进编码前（时机：design 定稿 / propose 并入裁决落定）；" +
							"open = 退回可认领（放弃接手、或确认在途会话已死）。closed 条目不可经此 reopen；" +
							"可与 progress 同调用补「由 change X 承接，方案见 …」（progress 为整字段替换，须传原文 + 追加全文）",
					}),
				),
			}),
			async execute(args, api) {
				return toDurable(executeEdit(args as never, cwdOf(api)));
			},
		}),
		defineTool({
			name: "backlog_close",
			description:
				"核销一条挂账：状态翻 closed、文件保留在盘（默认 list 不再出现，status=closed 显式可见，可考古）。" +
				"注意：核销 ≠ 删除——要彻底移除用 backlog_delete。处置完毕（清偿 / 并入方案 / 明确不做）即核销。",
			parameters: obj({
				fileName: str({ minLength: 1, description: "条目文件名（backlog_list 返回的身份名）" }),
				scope: scopeField,
			}),
			async execute(args, api) {
				return toDurable(executeClose(args as never, cwdOf(api)));
			},
		}),
		defineTool({
			name: "backlog_delete",
			description:
				"物理删除一条挂账条目（文件从盘上移除，不可考古）。注意：与 backlog_close 不同——" +
				"close 是核销保留在盘，delete 是彻底移除；常规清偿用 close，仅误记/彻底废弃才用 delete。",
			parameters: obj({
				fileName: str({ minLength: 1, description: "条目文件名（backlog_list 返回的身份名）" }),
				scope: scopeField,
			}),
			async execute(args, api) {
				return toDurable(executeDelete(args as never, cwdOf(api)));
			},
		}),
	],
});
