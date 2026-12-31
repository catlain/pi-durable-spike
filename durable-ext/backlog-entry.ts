// pi-backlog 执行层打包入口（纯函数：params + cwd → result）
export { executeAdd, executeEdit } from "../../pi-backlog/lib/entry-write.ts";
export { executeClose, executeDelete } from "../../pi-backlog/lib/entry-lifecycle.ts";
export { executeList } from "../../pi-backlog/lib/entry-query.ts";
// 结构化读取面（任务 6.17，design D16 ④）：readEntries / resolveBacklogDir 随打包同步进产物导出面，
// durable 侧（scan-input / router-close）从 ./backlog-engine.js 取——上游引用唯一通道 = 打包产物；
// 消费方不得直接 import ../../pi-backlog 源码（会把上游宿主包依赖拽进各岛解析链，tsconfig paths
// 之外的岛无该包，TS2307）。
export { readEntries, resolveBacklogDir } from "../../pi-backlog/lib/storage.ts";
