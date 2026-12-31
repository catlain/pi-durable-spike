// generated from @pi-atelier/shared-utils@1.15.1 2026-12-31T07:18:12.442Z by scripts/bundle-engines.mjs — do not edit

// ../pi-shared-utils/src/agents.ts
import * as fs from "node:fs";
import { homedir as homedir2 } from "node:os";
import * as path from "node:path";

// ../pi-shared-utils/src/paths.ts
import { homedir } from "node:os";
import { join } from "node:path";
var AGENT_DIR = process.env.PI_AGENT_DIR || join(homedir(), ".pi/agent");
var SETTINGS_PATH = join(AGENT_DIR, "settings.json");
var MODELS_CONFIG_PATH = join(AGENT_DIR, "models.json");
var MEMORY_MD_PATH = join(AGENT_DIR, "MEMORY.md");
var MEMORY_DIR = join(AGENT_DIR, "memory");
var MCP_CONFIG_PATH = join(AGENT_DIR, "mcp.json");
var MCP_CACHE_PATH = join(AGENT_DIR, "mcp-cache.json");
var AGENTS_DIR = join(AGENT_DIR, "agents");
var GLOBAL_RULES_PATH = join(AGENT_DIR, "extensions/shepherd/rules.json");

// ../pi-shared-utils/src/agents.ts
var SECONDARY_AGENTS_DIR = path.join(homedir2(), ".agents", "agents");
function searchDirs(cwd) {
  const dirs = [AGENTS_DIR];
  if (SECONDARY_AGENTS_DIR !== AGENTS_DIR) dirs.push(SECONDARY_AGENTS_DIR);
  if (cwd) {
    const projectAgents = path.join(cwd, ".pi", "agents");
    dirs.unshift(projectAgents);
  }
  return dirs;
}
function discoverAgents(cwd) {
  const dirs = searchDirs(cwd);
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".md") || f.startsWith("_")) continue;
      const name = f.replace(/\.md$/, "");
      if (seen.has(name)) continue;
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}
function getAgentDescription(name, cwd) {
  for (const dir of searchDirs(cwd)) {
    const filePath = path.join(dir, `${name}.md`);
    if (!fs.existsSync(filePath)) continue;
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const match = content.match(/^---\n([\s\S]*?)\n---/);
      if (match) {
        const descLine = match[1].split("\n").find((l) => l.startsWith("description:"));
        if (descLine) return descLine.replace(/^description:\s*/, "").trim();
      }
    } catch {
    }
  }
  return "(\u672A\u5B9A\u4E49\u63CF\u8FF0)";
}
function formatAgentsList(cwd) {
  const agents = discoverAgents(cwd);
  if (agents.length === 0) return "(\u65E0\u53EF\u7528\u5B50\u4EE3\u7406)";
  return agents.map((a) => `- **${a}**: ${getAgentDescription(a, cwd)}`).join("\n");
}
var agentCache = /* @__PURE__ */ new Map();
function loadAgentDef(agentName, cwd) {
  for (const searchDir of searchDirs(cwd)) {
    const filePath = path.join(searchDir, `${agentName}.md`);
    if (!fs.existsSync(filePath)) continue;
    const stat = fs.statSync(filePath);
    const cacheKey = filePath;
    const cached = agentCache.get(cacheKey);
    if (cached && cached.mtime === stat.mtimeMs) {
      return cached.def;
    }
    const content = fs.readFileSync(filePath, "utf-8");
    const def = parseAgentFile(content, agentName);
    if (def) {
      agentCache.set(cacheKey, { mtime: stat.mtimeMs, def });
      return def;
    }
  }
  return null;
}
function parseAgentFile(content, agentName) {
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!fmMatch) {
    return {
      name: agentName,
      tools: ["read", "grep", "find", "ls"],
      systemPrompt: content.trim()
    };
  }
  const fm = fmMatch[1];
  const body = content.slice(fmMatch[0].length).trim();
  const fields = {};
  for (const line of fm.split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      let val = line.slice(idx + 1).trim();
      if (val.startsWith('"') && val.endsWith('"') || val.startsWith("'") && val.endsWith("'")) {
        val = val.slice(1, -1);
      }
      fields[line.slice(0, idx).trim()] = val;
    }
  }
  return {
    name: fields.name || agentName,
    tools: fields.tools ? fields.tools.split(",").map((t) => t.trim()).filter(Boolean) : ["read", "grep", "find", "ls"],
    model: fields.model || void 0,
    thinking: fields.thinking || void 0,
    systemPrompt: body || content.trim()
  };
}
export {
  discoverAgents,
  formatAgentsList,
  getAgentDescription,
  loadAgentDef
};
