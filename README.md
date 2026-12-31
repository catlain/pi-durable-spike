# pi-durable-spike — Pi Durable 工作台

单 harness 进程 + Vue 网页的持久化工作台：把 catlain 仓库的 backlog 池交给 router 会话周期扫描分诊派单，owner 会话跑生产阶段、router 跑审查与归档阶段，全部状态落在 SQLite（`~/.pi/durable/workbench.sqlite`），崩溃重启从检查点续跑。

## 组成

- `workbench.ts` — 入口：harness + 12 扩展 registry + HTTP API + CLI/引擎副本自检
- `durable-ext/` — 扩展模块：router 派单/扫描/裁决/提交、owner 会话、问用户通道、`subagent` 工具、backlog/memory 照搬引擎、pi 机制对等层（skills / AGENTS.md / 命令展开）
- `web/` — Vue 3 单页：会话列表、transcript、待答问题区
- `tests/` — vitest 套件（`npm test`）

## 运行

```bash
node workbench.ts            # 后端 http://127.0.0.1:4173（db = ~/.pi/durable/workbench.sqlite）
cd web && npm run dev        # 前端 http://127.0.0.1:5173
```

## 依赖形态（岛仓规范）

- `@earendil-works/pi-coding-agent` 是 peerDependency（宿主提供）：类型经簇根 `_sdk-link` 解析、运行时经 `../_sdk-link/dist/index.js` 动态导入（`durable-ext/pi-context.ts`），本仓 node_modules 不实体化宿主 SDK
- fresh clone 后先跑簇级 `scripts/setup-typecheck.sh` 建 `_sdk-link`
- `npm install`（`.npmrc` 已设 `legacy-peer-deps=true`）
