import { createConfig } from "../vitest.config.base";

// 复用簇级共享基座的 createConfig（默认 include tests/**/*.test.ts、environment node、testTimeout 10000）。
// 注意：不启用 alias presets —— spike 的依赖真相在自身 node_modules（pi-durable 1.12.0 的传递依赖，
// pi-ai / chord / pi-schema 均为 1.12.0），基座的 SDK alias 会把包指到宿主全局 _sdk-link，造成版本错配。
export default createConfig({});
