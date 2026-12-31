// 工作区根（change durable-router-owner-worker tasks 6.15，run5 缺口修复）：durable 会话的工作目录 = 簇根，
// 而不是进程启动目录（pi-durable-spike/）。会话 cwd 决定：默认 scope 的挂账层（{cwd}/.pi/backlog/）、
// L2 记忆层（{cwd}/.pi/memory/）、项目 AGENTS.md / 技能 / 命令模板（.pi/skills、.pi/prompts）、bash 的工作目录。
// run5 实证：router 会话以 spike 目录为 cwd，backlog_add 默认 scope 把条目写进 pi-durable-spike/.pi/backlog/，
// 扫描输入读的是「全局层 + 簇根项目层」，这条它自己下一轮也扫不到。
// 本文件是唯一来源：workbench.ts 的执行环境目录与需要簇根的模块都从这里取（本文件在
// <簇根>/pi-durable-spike/durable-ext/ 下，上跳两级）。
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** 群岛簇主场（catlain/）——durable 会话的工作区。 */
export const CLUSTER_ROOT = resolve(here, "..", "..");
