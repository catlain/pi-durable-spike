// ../pi-shepherd/shepherd/rules.ts
import * as fs from "node:fs";
import * as path2 from "node:path";

// ../pi-shepherd/node_modules/@pi-atelier/shared-utils/src/agents.ts
import { homedir as homedir2 } from "node:os";
import * as path from "node:path";

// ../pi-shepherd/node_modules/@pi-atelier/shared-utils/src/paths.ts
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

// ../pi-shepherd/node_modules/@pi-atelier/shared-utils/src/agents.ts
var SECONDARY_AGENTS_DIR = path.join(homedir2(), ".agents", "agents");

// ../pi-shepherd/node_modules/@pi-atelier/shared-utils/src/ephemeral.ts
var MAX_HINTS = 100;
var _hints = [];
var _labels = [];
function pushHint(hint, label) {
  _hints.push(hint);
  _labels.push(label || void 0);
  if (_hints.length > MAX_HINTS) {
    const excess = _hints.length - MAX_HINTS;
    _hints.splice(0, excess);
    _labels.splice(0, excess);
  }
}

// ../pi-shepherd/node_modules/@pi-atelier/shared-utils/src/tokens.ts
var host;
var hostLoadError;
try {
  void import("@earendil-works/pi-coding-agent").then(
    (m) => {
      host = m;
    },
    (err) => {
      hostLoadError = err;
    }
  );
} catch (err) {
  hostLoadError = err;
}

// ../pi-shepherd/shepherd/ephemeral.ts
function pushRuleError(msg) {
  pushHint(`\u274C shepherd \u89C4\u5219\u683C\u5F0F\u9519\u8BEF: ${msg}`);
}

// ../pi-shepherd/shepherd/restore-log.ts
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
function logDiagnostic(line) {
  try {
    const dir = join3(homedir3(), ".pi", "agent", "logs");
    mkdirSync(dir, { recursive: true });
    const sid = (process.env.PI_SESSION_ID ?? "").slice(0, 8) || "-";
    appendFileSync(
      join3(dir, "shepherd.log"),
      `${(/* @__PURE__ */ new Date()).toISOString()} sid=${sid} ${line}
`
    );
  } catch {
  }
}

// ../pi-shepherd/shepherd/rules-types.ts
var isSubagent = () => !!(process.env.PI_SUBAGENT_AGENT || process.env.PI_SUBAGENT_SESSION);
var CODE_EXT_RE = /\.(py|rs|ts|js|toml|json)(\*|"|')?$/;
var VALID_CONDITION_FIELDS = [
  "path",
  "text",
  "glob",
  "result",
  "command",
  "reason"
];
var HOOK_ACTION_SUPPORT = {
  // tool-hooks.ts handleToolCall：block / rewrite / notify（steer 无消费分支）
  tool_call: ["block", "rewrite", "notify"],
  // tool-hooks.ts handleToolResult：steer / notify
  tool_result: ["steer", "notify"],
  // message-end.ts：steer / notify（steer 经 llmJudge 精判链路）
  message_end: ["steer", "notify"],
  // agent-hooks.ts agent_end：仅 notify（pushWarning + sendMessage 队列，无 steer 分支）
  agent_end: ["notify"],
  // agent-hooks.ts session_shutdown：仅 notify（ctx.ui.notify）
  session_shutdown: ["notify"],
  // before-request.ts：steer（pushWarning + sendMessage 入历史）/ notify（仅 pushWarning）
  before_provider_request: ["steer", "notify"],
  // compaction.ts：仅 steer
  session_compact: ["steer"]
};
function normalizeHook(rule) {
  return rule.hook || "tool_call";
}
var _warnedCombos = /* @__PURE__ */ new Set();
function warnUnsupportedAction(hook, rule) {
  const supported = HOOK_ACTION_SUPPORT[hook];
  const action = rule.action ?? "block";
  if (supported && supported.includes(action)) return;
  const key = `${hook}|${action}|${rule.comment}`;
  if (_warnedCombos.has(key)) return;
  _warnedCombos.add(key);
  logDiagnostic(
    `[shepherd] \u89C4\u5219 "${rule.comment ?? rule.pattern ?? "(\u672A\u547D\u540D)"}" \u7EC4\u5408\u65E0\u6548: hook=${hook} \u4E0D\u6D88\u8D39 action=${action}\uFF0C\u89C4\u5219\u9759\u9ED8\u5931\u6548\u2014\u2014\u8BF7\u7528 shepherd_rules \u5DE5\u5177\u4FEE\u590D`
  );
}

// ../pi-shepherd/shepherd/rules-match.ts
import { execSync as execSync2 } from "node:child_process";

// ../pi-shepherd/shepherd/git.ts
import { execSync } from "node:child_process";
function parseGitStatus() {
  const result = { dirty: [], untracked: [] };
  try {
    const status = execSync("git status --porcelain", {
      timeout: 5e3,
      stdio: ["pipe", "pipe", "pipe"],
      cwd: process.cwd()
    }).toString().trim();
    if (!status) return result;
    for (const line of status.split("\n")) {
      if (!line) continue;
      if (line.startsWith("??")) {
        result.untracked.push(line);
      } else {
        result.dirty.push(line);
      }
    }
  } catch {
  }
  return result;
}
function isGitDirty() {
  return parseGitStatus().dirty.length > 0;
}
function hasGitUntracked() {
  return parseGitStatus().untracked.length > 0;
}
function isGitDirtyOrUntracked() {
  const { dirty, untracked } = parseGitStatus();
  return dirty.length > 0 || untracked.length > 0;
}
function hasGitUncommittedChanges() {
  return isGitDirty();
}
function isInWorktree() {
  try {
    const cwd = process.cwd();
    if (/\/\.worktrees\/[^/]+/.test(cwd)) return true;
    const gitDir = execSync("git rev-parse --git-dir", {
      timeout: 5e3,
      stdio: ["pipe", "pipe", "pipe"]
    }).toString().trim();
    return gitDir !== ".git";
  } catch {
    return false;
  }
}

// ../pi-shepherd/shepherd/conditions.ts
function buildBuiltinContext(toolState, extra) {
  return {
    hasEdits: toolState?.hasEdits ?? false,
    readPaths: toolState?.tracker?.getReadPaths?.() ?? [],
    blockedCommandKeys: toolState?.tracker?.getBlockedCommandKeys?.() ?? [],
    ...extra
  };
}
function isQuestionEnding(text) {
  if (!text) return false;
  const noCodeBlocks = text.replace(/```[\s\S]*?```/g, "");
  const noInlineCode = noCodeBlocks.replace(/`[^`]+`/g, "");
  const prose = noInlineCode;
  if (!prose.trim()) return false;
  if (/[？?][\s]*(?:[\n]|$|[。.!,，、；;:：)）\]])/m.test(prose)) return true;
  if (/[？?]\s*$/m.test(prose)) return true;
  if (/(?:呢|吗|吧|嘛|么|啦|呗)\s*[？?。.!！,，、；;:\s]*$/m.test(prose)) return true;
  const confirmPatterns = [
    /要不要/,
    /你觉得/,
    /你想/,
    /确认(?:一下)?/,
    /可以吗/,
    /行不行/,
    /好不好/,
    /是不是/,
    /还是说/,
    /还是先/,
    /先(?:讨论|确认|看看)/,
    /等(?:你|你(?:的)?回复)/,
    /你(?:还)?(?:有|有没有)/,
    /(?:你|您)(?:觉得|想|希望|倾向|偏好)/,
    /请(?:确认|回复|告诉)/,
    /你来(?:决定|选|定)/,
    /直接改还是/
  ];
  for (const p of confirmPatterns) {
    if (p.test(prose)) return true;
  }
  return false;
}
function matchBuiltinCondition(builtin, ctx, cond) {
  switch (builtin) {
    case "always":
      return true;
    case "has_edits":
      return !!ctx.hasEdits;
    case "git_dirty":
      return (ctx.gitDirty ?? isGitDirty()) === true;
    case "git_untracked":
      return (ctx.gitUntracked ?? hasGitUntracked()) === true;
    case "git_uncommitted": {
      const dirty = ctx.gitDirty !== void 0 ? ctx.gitDirty : isGitDirty();
      const untracked = ctx.gitUntracked !== void 0 ? ctx.gitUntracked : hasGitUntracked();
      return dirty || untracked;
    }
    case "not_question_ending":
      return !isQuestionEnding(ctx.lastAssistantText ?? "");
    case "has_read": {
      const re = cond?._compiled;
      if (!re) return false;
      return (ctx.readPaths ?? []).some((p) => re.test(p));
    }
    case "command_hit": {
      const command = ctx.toolInput?.command;
      if (typeof command !== "string") return false;
      return (ctx.blockedCommandKeys ?? []).includes(command.trim());
    }
    case "timeout_gte": {
      return Number(ctx.toolInput?.timeout) >= (cond?.threshold ?? Number.POSITIVE_INFINITY);
    }
  }
}

// ../pi-shepherd/shepherd/tool-event-types.ts
function extractResultText(event) {
  if (!("content" in event)) return "";
  const content = event.content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
}

// ../pi-shepherd/shepherd/rules-match.ts
function stripCommitMessage(command) {
  return command.replace(/(-m|--message)(=)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/g, "$1=<msg>").replace(/(-m|--message)(\s+)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/g, "$1$2<msg>");
}
function getMatchTargets(tool, event, phase) {
  const result = phase === "tool_result" ? extractResultText(event) : "";
  if (tool === "bash") {
    const rawCommand = event.input?.command || "";
    const command = phase === "tool_call" && /(^|&&|;)\s*git\s+commit\b/.test(rawCommand) ? stripCommitMessage(rawCommand) : rawCommand;
    return {
      command,
      path: "",
      text: "",
      glob: "",
      result
    };
  }
  if (tool === "grep") {
    const pathVal2 = event.input?.path || "";
    const globVal = event.input?.glob || "";
    const patternVal = event.input?.pattern || "";
    if (globVal && !CODE_EXT_RE.test(globVal)) {
      return { result };
    }
    return { path: pathVal2, text: patternVal, command: "", glob: globVal, result };
  }
  const pathVal = event.input?.path || "";
  let text = "";
  if (tool === "edit") {
    const edits = event.input?.edits;
    if (Array.isArray(edits)) {
      text = edits.map((e) => e.newText || "").join("\n");
    }
  } else if (tool === "write") {
    text = event.input?.content || "";
  } else {
    const input = event.input;
    if (input && typeof input === "object") {
      text = JSON.stringify(input);
    }
  }
  return { path: pathVal, text, command: "", glob: "", result };
}
function ruleMatches(rule, toolOrTargets, targetsOrCtx, tool) {
  let targets;
  let ctx;
  let toolName;
  if (typeof toolOrTargets === "string") {
    toolName = toolOrTargets;
    targets = targetsOrCtx ?? {};
    ctx = void 0;
  } else {
    targets = toolOrTargets;
    ctx = targetsOrCtx;
    toolName = tool;
  }
  if (rule.conditions && rule.conditions.length > 0) {
    const logic = rule.conditionLogic ?? "and";
    if (logic === "or") {
      return rule.conditions.some((cond) => matchCondition(cond, targets, ctx));
    }
    return rule.conditions.every((cond) => matchCondition(cond, targets, ctx));
  }
  if (rule._compiled) {
    const field = toolName === "bash" ? "command" : "path";
    const target = targets[field] || "";
    return rule._compiled.test(target);
  }
  return false;
}
function matchCondition(cond, targets, ctx) {
  if (cond.builtin) {
    const result = matchBuiltinCondition(cond.builtin, ctx ?? {}, cond);
    return cond.negate ? !result : result;
  }
  const field = cond.field ?? "path";
  const target = targets[field] || "";
  const matched = cond._compiled?.test(target) ?? false;
  return cond.negate ? !matched : matched;
}
function toolMatches(ruleTool, eventTool) {
  if (!ruleTool) return true;
  return ruleTool.split("|").map((t) => t.trim()).includes(eventTool);
}
var _rtkAvailable;
function isRtkAvailable() {
  if (_rtkAvailable !== void 0) return _rtkAvailable;
  try {
    execSync2("which rtk", { timeout: 2e3, stdio: "pipe" });
    _rtkAvailable = true;
  } catch {
    _rtkAvailable = false;
  }
  return _rtkAvailable;
}

// ../pi-shepherd/shepherd/rules.ts
function loadRulesFromFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      const fileName = path2.basename(filePath);
      return {
        rules: [],
        error: `${fileName}: \u9876\u5C42\u5FC5\u987B\u662F JSON \u6570\u7EC4\uFF0C\u5F53\u524D\u662F ${typeof parsed}`
      };
    }
    return { rules: parsed };
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return { rules: [] };
    const fileName = path2.basename(filePath);
    const msg = e instanceof Error ? e.message : String(e);
    return { rules: [], error: `${fileName}: JSON \u89E3\u6790\u5931\u8D25 \u2014 ${msg}` };
  }
}
function compileRules(rules) {
  const active = rules.filter((r) => r.enabled !== false);
  for (const rule of active) {
    if (rule.conditions && rule.conditions.length > 0) {
      for (const cond of rule.conditions) {
        if (cond.builtin === "has_read" && !cond.pattern) continue;
        cond._compiled = new RegExp(cond.pattern ?? "", cond.flags || "");
      }
    } else if (rule.pattern) {
      rule._compiled = new RegExp(rule.pattern, rule.flags || "");
    }
    if (rule.check && (!rule.conditions || rule.conditions.length === 0)) {
      const builtinName = rule.check === "has_edits" ? "has_edits" : rule.check;
      rule.conditions = [{ builtin: builtinName }];
    }
    rule.hook = normalizeHook(rule);
    if (!rule.tool) rule.tool = "bash";
    if (!rule.action) rule.action = "block";
    if (rule.llmJudge) {
      const problems = [];
      if (typeof rule.llmJudge.prompt !== "string" || rule.llmJudge.prompt.trim() === "") {
        problems.push("llmJudge.prompt \u7F3A\u5931\u6216\u4E3A\u7A7A");
      }
      if (rule.hook !== "message_end" && rule.hook !== "before_provider_request") {
        problems.push(
          `llmJudge \u4EC5\u652F\u6301 message_end / before_provider_request hook\uFF0C\u5F53\u524D hook=${rule.hook}`
        );
      }
      if (problems.length > 0) {
        logDiagnostic(`[shepherd] \u89C4\u5219 "${rule.comment ?? rule.pattern ?? "(\u672A\u547D\u540D)"}" llmJudge \u914D\u7F6E\u65E0\u6548: ${problems.join("\uFF1B")}\uFF0C\u5DF2\u5265\u79BB llmJudge\uFF08\u964D\u7EA7\u4E3A\u7EAF\u6B63\u5219\uFF09`);
        delete rule.llmJudge;
      }
    }
    if (rule.judgeSource && rule.hook !== "before_provider_request") {
      logDiagnostic(
        `[shepherd] \u89C4\u5219 "${rule.comment ?? "(\u672A\u547D\u540D)"}" judgeSource \u4EC5\u5728 before_provider_request hook \u4E0B\u751F\u6548\uFF0C\u5F53\u524D hook=${rule.hook}\uFF0C\u5DF2\u5FFD\u7565`
      );
      delete rule.judgeSource;
    }
    warnUnsupportedAction(rule.hook, rule);
  }
  return active;
}
var _cacheKey = "";
var _cacheValue = [];
function buildCacheKey(rulesDir) {
  const parts = [];
  if (rulesDir) {
    const globalPath = path2.join(rulesDir, "rules.json");
    try {
      parts.push(`${globalPath}:${fs.statSync(globalPath).mtimeMs}`);
    } catch {
      parts.push(`${globalPath}:none`);
    }
  }
  const projectPath = path2.join(process.cwd(), ".pi", "extensions", "shepherd-rules.json");
  try {
    parts.push(`${projectPath}:${fs.statSync(projectPath).mtimeMs}`);
  } catch {
    parts.push(`${projectPath}:none`);
  }
  return parts.join("|");
}
function invalidateRulesCache() {
  _cacheKey = "";
  _cacheValue = [];
}
function loadRules(rulesDir, options) {
  const key = buildCacheKey(rulesDir);
  if (key === _cacheKey) return _cacheValue;
  const allRules = [];
  const errors = [];
  if (rulesDir) {
    const result = loadRulesFromFile(path2.join(rulesDir, "rules.json"));
    allRules.push(...result.rules);
    if (result.error) errors.push(result.error);
  }
  const projectRulesPath = path2.join(process.cwd(), ".pi", "extensions", "shepherd-rules.json");
  if (fs.existsSync(projectRulesPath)) {
    const result = loadRulesFromFile(projectRulesPath);
    allRules.push(...result.rules);
    if (result.error) errors.push(result.error);
  }
  if (errors.length > 0) {
    const msg = errors.join("\uFF1B");
    logDiagnostic(`[shepherd] \u89C4\u5219\u6587\u4EF6\u683C\u5F0F\u9519\u8BEF: ${msg}`);
    pushRuleError(msg);
  }
  _cacheKey = key;
  _cacheValue = compileRules(allRules);
  return _cacheValue;
}

// ../pi-shepherd/shepherd/state-tracker.ts
var StateTracker = class {
  toolCounts = /* @__PURE__ */ new Map();
  toolChars = /* @__PURE__ */ new Map();
  consecutiveErrors = 0;
  /** 会话内已成功 read 的文件路径集合（has_read 谓词数据源；只增不减，会话生命周期） */
  readPaths = /* @__PURE__ */ new Set();
  /** 会话内已被 block 拦截的命令键集合（command_hit 谓词数据源；会话级、只增不减、block 写入、与 readPaths 同生命周期） */
  blockedCommandKeys = /* @__PURE__ */ new Set();
  /** 规则级触发状态：key = comment（规则唯一标识），value = { triggered, firedCount } */
  ruleStates = /* @__PURE__ */ new Map();
  /** 每次 tool_result 调用，自动更新状态 */
  update(toolName, resultChars, isError) {
    this.toolCounts.set(toolName, (this.toolCounts.get(toolName) ?? 0) + 1);
    this.toolChars.set(
      toolName,
      (this.toolChars.get(toolName) ?? 0) + resultChars
    );
    this.consecutiveErrors = isError ? this.consecutiveErrors + 1 : 0;
  }
  /** 记录一次成功读取的文件路径（tool_result：toolName === "read" 且非 error） */
  addReadPath(path3) {
    if (path3) this.readPaths.add(path3);
  }
  /** 会话内已成功 read 的路径快照（has_read 谓词用） */
  getReadPaths() {
    return [...this.readPaths];
  }
  /** 记录一条被 block 拦截的命令键（内部 trim；写入点 = tool_call 求值返回 block 的时刻） */
  addBlockedCommandKey(command) {
    const key = command.trim();
    if (key) this.blockedCommandKeys.add(key);
  }
  /** 会话内已被拦截的命令键快照（command_hit 谓词用） */
  getBlockedCommandKeys() {
    return [...this.blockedCommandKeys];
  }
  /** 判断规则的状态条件是否满足 */
  matches(condition) {
    const kind = condition.countKind ?? "calls";
    let value;
    if (kind === "errors") {
      value = this.consecutiveErrors;
    } else if (kind === "chars") {
      value = (condition.tools ?? []).reduce(
        (sum, t) => sum + (this.toolChars.get(t) ?? 0),
        0
      );
    } else {
      value = (condition.tools ?? []).reduce(
        (sum, t) => sum + (this.toolCounts.get(t) ?? 0),
        0
      );
    }
    if (condition.gte != null && value < condition.gte) return false;
    if (condition.lte != null && value > condition.lte) return false;
    return true;
  }
  /** 检查当前 toolName 是否触发 resetOn → 重置匹配规则的计数 */
  resetIf(toolName, rules) {
    for (const rule of rules) {
      if (rule.resetOn?.includes(toolName)) {
        if (rule.state?.tools) {
          for (const t of rule.state.tools) {
            this.toolCounts.delete(t);
            this.toolChars.delete(t);
          }
        }
        const key = rule.comment;
        if (this.ruleStates.has(key)) {
          this.ruleStates.get(key).triggered = false;
        }
        rule._triggered = false;
      }
    }
  }
  /** 获取格式化信息（用于 reason 模板替换） */
  getStats(tools) {
    return {
      count: tools.reduce((s, t) => s + (this.toolCounts.get(t) ?? 0), 0),
      chars: tools.reduce((s, t) => s + (this.toolChars.get(t) ?? 0), 0)
    };
  }
  /** 规则是否已触发（持久化在 StateTracker 内，不受 loadRules 重新创建实例影响） */
  isTriggered(ruleKey) {
    return this.ruleStates.get(ruleKey)?.triggered ?? false;
  }
  /** 标记规则已触发，返回当前触发次数 */
  markTriggered(ruleKey) {
    const s = this.ruleStates.get(ruleKey) ?? {
      triggered: true,
      firedCount: 0
    };
    s.triggered = true;
    s.firedCount++;
    this.ruleStates.set(ruleKey, s);
    return s.firedCount;
  }
  /** 计算递增阈值：baseThreshold + firedCount * step */
  nextThreshold(baseThreshold, ruleKey, step = 5) {
    const firedCount = this.ruleStates.get(ruleKey)?.firedCount ?? 0;
    return baseThreshold + firedCount * step;
  }
};
export {
  CODE_EXT_RE,
  HOOK_ACTION_SUPPORT,
  StateTracker,
  VALID_CONDITION_FIELDS,
  buildBuiltinContext,
  compileRules,
  getMatchTargets,
  hasGitUncommittedChanges,
  hasGitUntracked,
  invalidateRulesCache,
  isGitDirty,
  isGitDirtyOrUntracked,
  isInWorktree,
  isQuestionEnding,
  isRtkAvailable,
  isSubagent,
  loadRules,
  loadRulesFromFile,
  matchBuiltinCondition,
  normalizeHook,
  ruleMatches,
  toolMatches,
  warnUnsupportedAction
};
