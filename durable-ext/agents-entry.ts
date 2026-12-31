// @pi-atelier/shared-utils agents 执行层打包入口（任务 6.7：agent 发现与 frontmatter 解析复用
// shared-utils，SHALL NOT 在 durable 侧重写——design D14 ③ / ADR-0096 同源；导出面是 TS 源
// （package.json exports `./*` → `./src/*.ts`），spike 跑裸 node，复用走既有「照搬引擎」esbuild 模式，
// 与 backlog-engine.js / memory-engine.js 同款：esbuild 打包为 agents-engine.js 后由 subagent.ts 引用）。
export { AgentDef } from "../../pi-shared-utils/src/agents.ts";
export { discoverAgents, getAgentDescription, formatAgentsList, loadAgentDef } from "../../pi-shared-utils/src/agents.ts";
