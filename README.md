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

- `@earendil-works/pi-coding-agent` 是 peerDependency（宿主提供）：运行时由 `durable-ext/pi-context.ts` / `shepherd-engine.js` 动态 import（specifier `../../_sdk-link/dist/index.js`，即簇根 `_sdk-link`；失败则退裸包名并告警一次），本仓 node_modules 不实体化宿主 SDK
- 类型也经同一处解析：`tsconfig.json` 的 `paths` 把 `@earendil-works/pi-coding-agent` 指到 `../_sdk-link/dist/index.d.ts`（`shepherd-engine.js` 的 `void import` 使该包进入 typecheck 范围，listFiles 中 `_sdk-link` 下 d.ts 共 126 个）——**fresh clone 不建 `_sdk-link` 就 `npm run typecheck` 会撞 TS2307**
- fresh clone 后先跑簇级 `setup-typecheck.sh`（簇根，`bash setup-typecheck.sh`）建 `_sdk-link`（运行时与 typecheck 都需要；durable SDK 类型另来自本仓 `node_modules/@earendil-works/pi-durable`）
- `npm install`（`.npmrc` 已设 `legacy-peer-deps=true`）
- 验证：`npm test`（vitest）+ `npm run typecheck`（`tsc --noEmit`，根 `tsconfig.json`；vitest 走 esbuild 转译不做类型检查，两门禁互不替代）
