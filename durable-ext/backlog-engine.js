// generated from pi-backlog@78550ca 2026-12-31T07:18:12.442Z by scripts/bundle-engines.mjs — do not edit

// ../pi-backlog/lib/entry-write.ts
import { existsSync as existsSync2, readFileSync as readFileSync2, writeFileSync } from "node:fs";
import * as path5 from "node:path";

// ../pi-backlog/lib/entry-common.ts
import * as path3 from "node:path";

// ../pi-backlog/lib/storage.ts
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import * as path2 from "node:path";

// ../pi-backlog/lib/entry-format.ts
var FIELD_LINE = /^-\s*(状态|到哪了|涉及|边界):\s*(.*)$/;
var HEADING_LINE = /^#\s+(.+)$/;
function serializeFieldValue(label, value) {
  return value.trim().split("\n").map((line, index) => {
    const body = line.trimEnd();
    if (index === 0) return `- ${label}: ${body}`;
    return body === "" ? "" : `  ${body}`;
  });
}
function serializeEntry(entry) {
  const lines = [`# ${entry.what.replace(/\s*\n+\s*/g, " ").trim()}`];
  lines.push(`- \u72B6\u6001: ${entry.status}`);
  if (entry.progress?.trim()) lines.push(...serializeFieldValue("\u5230\u54EA\u4E86", entry.progress));
  lines.push(...serializeFieldValue("\u6D89\u53CA", entry.anchors));
  if (entry.boundary?.trim()) lines.push(...serializeFieldValue("\u8FB9\u754C", entry.boundary));
  return `${lines.join("\n")}
`;
}
function parseEntry(fileName, raw) {
  const entry = {
    fileName,
    what: fileName.replace(/\.md$/, ""),
    status: "open",
    anchors: ""
  };
  let current = null;
  const flush = () => {
    if (!current) return;
    const value = current.lines.join("\n").replace(/^\n+/, "").replace(/\s+$/, "");
    if (value) {
      if (current.key === "\u5230\u54EA\u4E86") entry.progress = value;
      else if (current.key === "\u6D89\u53CA") entry.anchors = value;
      else entry.boundary = value;
    }
    current = null;
  };
  for (const line of raw.split("\n")) {
    const text = line.replace(/\r$/, "");
    const heading = text.match(HEADING_LINE);
    if (heading) {
      flush();
      entry.what = heading[1].trim();
      continue;
    }
    const field = text.match(FIELD_LINE);
    if (field) {
      flush();
      const value = field[2].trim();
      if (field[1] === "\u72B6\u6001") {
        if (value === "open" || value === "in_progress" || value === "closed") {
          entry.status = value;
        }
      } else {
        current = { key: field[1], lines: [value] };
      }
      continue;
    }
    if (current) {
      current.lines.push(/^\s*$/.test(text) ? "" : text.replace(/^ {2}/, ""));
    }
  }
  flush();
  return entry;
}

// ../pi-backlog/lib/types.ts
import { homedir } from "node:os";
import * as path from "node:path";
var AGENT_DIR = path.join(homedir(), ".pi/agent");
var GLOBAL_BACKLOG_DIR = path.join(AGENT_DIR, "backlog");

// ../pi-backlog/lib/storage.ts
function reject(text) {
  return { content: [{ type: "text", text }], details: {}, isError: true };
}
function parseScope(scope) {
  return scope === "global" ? "global" : "project";
}
function scopeLabel(scope) {
  return scope === "global" ? "\u5168\u5C40" : "\u9879\u76EE";
}
function resolveBacklogDir(scope, cwd) {
  return scope === "global" ? GLOBAL_BACKLOG_DIR : path2.join(cwd || process.cwd(), ".pi", "backlog");
}
function sanitizeFileName(rawName) {
  const trimmed = rawName.trim();
  if (!trimmed || trimmed === ".md") return null;
  const fileName = `${trimmed.replace(/\.md$/, "")}.md`;
  if (fileName.includes("/") || fileName.includes("\\")) return null;
  if (fileName.includes("..")) return null;
  return fileName;
}
function validateEntryFields(fields) {
  if (!fields.what || !fields.what.trim()) {
    return "\u274C \u7F3A\u300C\u662F\u4EC0\u4E48\u300D\u2014\u2014\u4E3A\u5FC5\u586B\u9879\uFF08\u4E00\u53E5\u8BDD\u63CF\u8FF0\u6B20\u7740\u7684\u4E8B\uFF09\uFF0C\u4E0D\u80FD\u4E3A\u7A7A\u6216\u5168\u7A7A\u767D";
  }
  if (!fields.anchors || !fields.anchors.trim()) {
    return "\u274C \u7F3A\u300C\u6D89\u53CA\u300D\u951A\u70B9\u2014\u2014\u300C\u6D89\u53CA\u300D\u4E3A\u5FC5\u586B\u9879\uFF08\u22651 \u4E2A\u951A\u70B9\uFF1A\u4F1A\u8BDD ID + \u5B9A\u4F4D\u8BCD / change / ADR / \u6587\u4EF6\u8DEF\u5F84\uFF09\uFF0C\u5B83\u662F\u56DE\u5F52\u70B9\u53D6\u8BC1\u7684\u552F\u4E00\u5165\u53E3\uFF0C\u7F3A\u5B83\u6761\u76EE\u4E0D\u53EF\u56DE\u5F52";
  }
  if (!fields.progress || !fields.progress.trim()) {
    return "\u274C \u7F3A\u300C\u5230\u54EA\u4E86\u300D\u2014\u2014\u5230\u54EA\u4E86\u4E3A\u5FC5\u586B\u9879\uFF08\u8BA8\u8BBA\u8FDB\u5C55\uFF1A\u5DF2\u6709\u89C2\u70B9 / \u503E\u5411 / \u5361\u5728\u54EA / \u4E0B\u4E00\u6B65\uFF09\uFF0C\u4E0D\u80FD\u4E3A\u7A7A\u6216\u5168\u7A7A\u767D";
  }
  return null;
}
function randomSuffix() {
  return Math.floor(Math.random() * 256).toString(16).padStart(2, "0");
}
function timestampPrefix(now = /* @__PURE__ */ new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}
function generateEntryFileName(exists, timeSrc = () => /* @__PURE__ */ new Date(), maxTries = 8) {
  for (let i = 0; i < maxTries; i++) {
    const name = `${timestampPrefix(timeSrc())}-${randomSuffix()}.md`;
    if (!exists(name)) return name;
  }
  return null;
}
function listEntryFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".md")).sort().reverse();
}
function readEntries(dir) {
  const entries = [];
  const skipped = [];
  for (const fileName of listEntryFiles(dir)) {
    try {
      entries.push(parseEntry(fileName, readFileSync(path2.join(dir, fileName), "utf-8")));
    } catch {
      skipped.push(fileName);
    }
  }
  return { entries, skipped };
}
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

// ../pi-backlog/lib/entry-common.ts
function locateTarget(fileName, scope, cwd) {
  if (!fileName || !fileName.trim()) {
    return reject("\u274C \u7F3A\u5C11 fileName \u53C2\u6570\uFF08backlog_list \u53EF\u67E5\u73B0\u6709\u6761\u76EE\uFF09");
  }
  const safe = sanitizeFileName(fileName);
  if (!safe) {
    return reject(
      `\u274C \u975E\u6CD5\u6587\u4EF6\u540D\u300C${fileName}\u300D\uFF1A\u4E0D\u5F97\u5305\u542B\u8DEF\u5F84\u5206\u9694\u7B26\uFF08/ \\\uFF09\u6216 ".." \u7A7F\u8D8A`
    );
  }
  const effectiveScope = parseScope(scope);
  const dir = resolveBacklogDir(effectiveScope, cwd);
  return { filePath: path3.join(dir, safe), dir, scope: effectiveScope };
}
function notFound(filePath, scope) {
  const otherScope = scope === "global" ? "project" : "global";
  return reject(
    `\u274C \u76EE\u6807\u4E0D\u5B58\u5728\uFF1A${filePath}
\uFF08${scopeLabel(scope)}\u5C42\u65E0\u6B64\u6761\u76EE\u3002\u6587\u4EF6\u540D\u53EF\u7528 backlog_list \u67E5\u770B\uFF1B\u82E5\u6761\u76EE\u5728\u53E6\u4E00\u5C42\u7EA7\uFF0C\u7528 scope=${otherScope} \u91CD\u8BD5\uFF09`
  );
}
function mergeEntry(current, patch) {
  const next = { ...current };
  if (patch.what !== void 0) next.what = patch.what.trim();
  if (patch.anchors !== void 0) next.anchors = patch.anchors.trim();
  if (patch.progress !== void 0) {
    if (patch.progress.trim()) next.progress = patch.progress.trim();
    else delete next.progress;
  }
  if (patch.boundary !== void 0) {
    if (patch.boundary.trim()) next.boundary = patch.boundary.trim();
    else delete next.boundary;
  }
  return next;
}

// ../pi-backlog/lib/entry-status.ts
import * as path4 from "node:path";
function resolveStatusTransition(current, params, target) {
  if (params.status === void 0) return { kind: "proceed", next: current };
  const requested = params.status;
  if (requested !== "open" && requested !== "in_progress") {
    return {
      kind: "result",
      result: reject(
        `\u274C \u975E\u6CD5 status\u300C${requested}\u300D\uFF1Aedit \u4EC5\u63A5\u53D7 open / in_progress \u4E92\u8F6C\uFF08closed \u8D70 backlog_close\uFF09
\uFF08\u672C\u6B21\u4FEE\u6539\u672A\u843D\u76D8\uFF09`
      )
    };
  }
  if (current === "closed") {
    return {
      kind: "result",
      result: reject(
        "\u274C closed \u6761\u76EE\u4E0D\u53EF\u7ECF edit \u6539\u72B6\u6001\uFF08\u65E0 reopen \u901A\u9053\uFF09\n\u8981\u91CD\u5F00\uFF1Abacklog_add \u540C\u5185\u5BB9\u65B0\u5EFA\uFF08\u300C\u5230\u54EA\u4E86\u300D\u8865\u6539\u5224\u8BB0\u5F55\uFF09\uFF0C\u672C\u6761\u4FDD\u6301 closed \u4F5C\u8003\u53E4\n\uFF08\u672C\u6B21\u4FEE\u6539\u672A\u843D\u76D8\uFF09"
      )
    };
  }
  if (current === requested) {
    const onlyStatus = params.what === void 0 && params.progress === void 0 && params.anchors === void 0 && params.boundary === void 0;
    if (onlyStatus) {
      return {
        kind: "result",
        result: {
          content: [
            {
              type: "text",
              text: `\u2139\uFE0F \u8BE5\u6761\u76EE\u5DF2\u662F ${requested} \u6001\uFF08\u7FFB\u8F6C\u5E42\u7B49\uFF0C\u672A\u5199\u76D8\uFF09\uFF1A${target.filePath}`
            }
          ],
          details: {
            fileName: path4.basename(target.filePath),
            scope: target.scope,
            status: requested
          }
        }
      };
    }
    return { kind: "proceed", next: current };
  }
  return { kind: "proceed", next: requested };
}
function updatedText(prev, next, scope, filePath) {
  const where = `\uFF08${scopeLabel(scope)}\u5C42\uFF09\uFF1A${filePath}`;
  if (prev === "open" && next === "in_progress") {
    return `\u2705 \u5DF2\u6807\u4E3A\u8FDB\u884C\u4E2D\uFF08in_progress\uFF09${where}
\u5176\u4ED6\u4F1A\u8BDD backlog_list \u89C1 [\u8FDB\u884C\u4E2D] \u5373\u4E0D\u518D\u8DDF\u8FDB\uFF1B\u5904\u7F6E\u5B8C\u6BD5 backlog_close \u6838\u9500\u3002`;
  }
  if (prev === "in_progress" && next === "open") {
    return `\u2705 \u5DF2\u9000\u56DE open\uFF08\u53EF\u88AB\u8BA4\u9886\uFF09${where}`;
  }
  const kept = next === "in_progress" ? "\uFF08\u72B6\u6001\u4FDD\u6301 in_progress\uFF09" : "";
  return `\u2705 \u5DF2\u66F4\u65B0${kept}${where}`;
}

// ../pi-backlog/node_modules/@pi-atelier/shared-utils/src/file-lock.ts
import { mkdirSync as mkdirSync2, rmdirSync, statSync } from "node:fs";
function removeLockDir(lockDir) {
  try {
    rmdirSync(lockDir);
  } catch {
  }
}
var LOCK_STALE_MS = 1e4;
var LOCK_MAX_ATTEMPTS = 50;
var LOCK_RETRY_DELAY_MS = 20;
function acquireLock(filePath) {
  const lockDir = `${filePath}.lock`;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      mkdirSync2(lockDir);
      return;
    } catch (err) {
      if (!(err instanceof Error) || err.code !== "EEXIST") throw err;
      try {
        const stat = statSync(lockDir);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          removeLockDir(lockDir);
          continue;
        }
      } catch {
        continue;
      }
      const start = Date.now();
      while (Date.now() - start < LOCK_RETRY_DELAY_MS) {
      }
    }
  }
  throw Object.assign(new Error(`\u65E0\u6CD5\u83B7\u53D6\u6587\u4EF6\u9501: ${lockDir}\uFF08\u5C1D\u8BD5 ${LOCK_MAX_ATTEMPTS} \u6B21\u540E\u8D85\u65F6\uFF09`), {
    name: "FileLockTimeoutError"
  });
}
function releaseLock(filePath) {
  removeLockDir(`${filePath}.lock`);
}
function withFileLock(filePath, fn) {
  acquireLock(filePath);
  try {
    return fn();
  } finally {
    releaseLock(filePath);
  }
}
function isLockTimeoutError(err) {
  return err instanceof Error && (err.name === "FileLockTimeoutError" || err.message.includes("\u65E0\u6CD5\u83B7\u53D6\u6587\u4EF6\u9501"));
}

// ../pi-backlog/lib/write-lock.ts
function withEntryLock(lockTarget, fn) {
  return withFileLock(lockTarget, fn);
}
function lockTimeoutResult(targetDesc) {
  return {
    content: [
      {
        type: "text",
        text: `\u23F3 \u7B49\u5F85\u6587\u4EF6\u9501\u8D85\u65F6\uFF0C\u653E\u5F03\u5199\u5165 ${targetDesc}\u3002
\u5176\u4ED6\u4F1A\u8BDD\u53EF\u80FD\u6B63\u5728\u5199\u5165\u540C\u4E00\u76EE\u6807\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\uFF08fail-closed\uFF1A\u5B81\u53EF\u653E\u5F03\u4E5F\u4E0D\u8986\u76D6\u4ED6\u65B9\u5199\u5165\uFF09\u3002`
      }
    ],
    details: {},
    isError: true
  };
}

// ../pi-backlog/lib/entry-write.ts
var RETIRED_POOL_MARKER = "backlog-pool--";
function executeAdd(params, cwd) {
  const validationError = validateEntryFields(params);
  if (validationError) return reject(validationError);
  if (params.anchors.includes(RETIRED_POOL_MARKER)) {
    return reject(
      "\u274C \u951A\u70B9\u987B\u6307\u5411\u8BC1\u636E\u672C\u8EAB\uFF08\u6587\u4EF6 / \u6587\u6863 / commit / \u4F1A\u8BDD\u8BB0\u5F55\uFF09\uFF0C\u4E0D\u6307\u5411\u6C60\u6587\u4EF6\u7684\u8F6C\u8FF0"
    );
  }
  const progressLen = (params.progress ?? "").length;
  if (progressLen < 80) {
    return reject(
      `\u274C \u300C\u5230\u54EA\u4E86\u300D\u4E0D\u8DB3 80 \u5B57\u7B26\uFF08\u7C97\u7B5B\u4E0B\u9650\uFF0C\u6321\u96F6\u4E0A\u4E0B\u6587\u6761\u76EE\uFF1B\u5F53\u524D ${progressLen} \u5B57\u7B26\uFF09`
    );
  }
  const scope = parseScope(params.scope);
  const dir = resolveBacklogDir(scope, cwd);
  ensureDir(dir);
  try {
    return withEntryLock(dir, () => {
      const fileName = generateEntryFileName((name) => existsSync2(path5.join(dir, name)));
      if (!fileName) {
        return reject("\u274C \u751F\u6210\u6761\u76EE\u6587\u4EF6\u540D\u5931\u8D25\uFF08\u91CD\u8BD5\u540E\u4ECD\u51B2\u7A81\uFF09\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
      }
      const entry = {
        fileName,
        what: params.what.trim(),
        status: "open",
        progress: params.progress?.trim() || void 0,
        anchors: params.anchors.trim(),
        boundary: params.boundary?.trim() || void 0
      };
      writeFileSync(path5.join(dir, fileName), serializeEntry(entry), "utf-8");
      return {
        content: [
          {
            type: "text",
            text: `\u2705 \u5DF2\u6302\u8D26\uFF08${scopeLabel(scope)}\u5C42\uFF09\uFF1A${path5.join(dir, fileName)}
\u6587\u4EF6\u540D\uFF1A${fileName}\uFF08\u5373\u6761\u76EE\u8EAB\u4EFD\uFF0Cbacklog_edit / backlog_close / backlog_delete \u7528\u5B83\u5B9A\u4F4D\uFF1Bbacklog_list \u9ED8\u8BA4\u5217\u51FA open \u6761\u76EE\uFF09`
          }
        ],
        details: { fileName, scope, status: "open" }
      };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(`${dir} \u4E0B\u7684\u65B0\u6761\u76EE`);
    throw err;
  }
}
function executeEdit(params, cwd) {
  if (params.what === void 0 && params.progress === void 0 && params.anchors === void 0 && params.boundary === void 0 && params.status === void 0) {
    return reject(
      "\u672A\u4F20\u4EFB\u4F55\u53EF\u4FEE\u6539\u5B57\u6BB5\uFF08what / progress / anchors / boundary / status \u81F3\u5C11\u4F20\u4E00\u4E2A\uFF09"
    );
  }
  const located = locateTarget(params.fileName, params.scope, cwd);
  if ("content" in located) return located;
  const { filePath, scope } = located;
  if (!existsSync2(path5.dirname(filePath))) return notFound(filePath, scope);
  try {
    return withEntryLock(filePath, () => {
      if (!existsSync2(filePath)) return notFound(filePath, scope);
      const current = parseEntry(path5.basename(filePath), readFileSync2(filePath, "utf-8"));
      const transition = resolveStatusTransition(current.status, params, { filePath, scope });
      if (transition.kind === "result") return transition.result;
      const merged = mergeEntry(current, params);
      merged.status = transition.next;
      const mergedError = validateEntryFields({
        what: merged.what,
        progress: merged.progress,
        anchors: merged.anchors
      });
      if (mergedError) {
        return reject(`${mergedError}
\uFF08\u672C\u6B21\u4FEE\u6539\u672A\u843D\u76D8\uFF09`);
      }
      writeFileSync(filePath, serializeEntry(merged), "utf-8");
      return {
        content: [
          {
            type: "text",
            text: updatedText(current.status, transition.next, scope, filePath)
          }
        ],
        details: { fileName: path5.basename(filePath), scope, status: transition.next }
      };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(filePath);
    throw err;
  }
}

// ../pi-backlog/lib/entry-lifecycle.ts
import { existsSync as existsSync3, readFileSync as readFileSync3, unlinkSync, writeFileSync as writeFileSync2 } from "node:fs";
import * as path6 from "node:path";
function executeClose(params, cwd) {
  const located = locateTarget(params.fileName, params.scope, cwd);
  if ("content" in located) return located;
  const { filePath, scope } = located;
  if (!existsSync3(path6.dirname(filePath))) return notFound(filePath, scope);
  try {
    return withEntryLock(filePath, () => {
      if (!existsSync3(filePath)) return notFound(filePath, scope);
      const current = parseEntry(path6.basename(filePath), readFileSync3(filePath, "utf-8"));
      if (current.status === "closed") {
        return {
          content: [
            {
              type: "text",
              text: `\u2139\uFE0F \u8BE5\u6761\u76EE\u5DF2\u662F closed \u6001\uFF08\u6838\u9500\u5E42\u7B49\uFF09\uFF1A${filePath}\uFF08\u6587\u4EF6\u4FDD\u7559\u5728\u76D8\uFF0C\u53EF\u8003\u53E4\uFF09`
            }
          ],
          details: { fileName: path6.basename(filePath), scope, status: "closed" }
        };
      }
      writeFileSync2(filePath, serializeEntry({ ...current, status: "closed" }), "utf-8");
      return {
        content: [
          {
            type: "text",
            text: `\u2705 \u5DF2\u6838\u9500\uFF08closed\uFF09\uFF1A${filePath}
\u6761\u76EE\u6587\u4EF6\u4FDD\u7559\u5728\u76D8\uFF08\u9ED8\u8BA4 list \u4E0D\u518D\u51FA\u73B0\uFF0Cbacklog_list status=closed \u663E\u5F0F\u53EF\u89C1\uFF09\u3002`
          }
        ],
        details: { fileName: path6.basename(filePath), scope, status: "closed" }
      };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(filePath);
    throw err;
  }
}
function executeDelete(params, cwd) {
  const located = locateTarget(params.fileName, params.scope, cwd);
  if ("content" in located) return located;
  const { filePath, scope } = located;
  if (!existsSync3(path6.dirname(filePath))) return notFound(filePath, scope);
  try {
    return withEntryLock(filePath, () => {
      if (!existsSync3(filePath)) return notFound(filePath, scope);
      unlinkSync(filePath);
      return {
        content: [
          {
            type: "text",
            text: `\u{1F5D1}\uFE0F \u5DF2\u7269\u7406\u79FB\u9664\uFF08${scopeLabel(scope)}\u5C42\uFF09\uFF1A${filePath}`
          }
        ],
        details: { fileName: path6.basename(filePath), scope, deleted: true }
      };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(filePath);
    throw err;
  }
}

// ../pi-backlog/lib/entry-query.ts
import { statSync as statSync2 } from "node:fs";
import * as path7 from "node:path";
function matchesStatus(entry, status) {
  switch (status) {
    case "all":
      return true;
    case "open":
      return entry.status !== "closed";
    case "available":
      return entry.status === "open";
    case "in_progress":
      return entry.status === "in_progress";
    case "closed":
      return entry.status === "closed";
  }
}
function entryFlag(entry, dir) {
  if (entry.status === "closed") return " [\u5DF2\u5173\u95ED]";
  if (entry.status !== "in_progress") return "";
  try {
    const m = statSync2(path7.join(dir, entry.fileName)).mtime;
    const p = (n) => String(n).padStart(2, "0");
    return ` [\u8FDB\u884C\u4E2D \xB7 ${p(m.getMonth() + 1)}-${p(m.getDate())} ${p(m.getHours())}:${p(m.getMinutes())}]`;
  } catch {
    return " [\u8FDB\u884C\u4E2D]";
  }
}
var EMPTY_STATUS_DESC = {
  open: "\u65E0 open \u6761\u76EE",
  available: "\u65E0 available \u6761\u76EE\uFF08open \u4E14\u672A\u8FDB\u884C\u4E2D\u2014\u2014\u8981\u4E48\u6CA1\u6709 open \u6761\u76EE\uFF0C\u8981\u4E48\u5168\u5DF2\u5728\u9014\uFF09",
  in_progress: "\u65E0 in_progress \u6761\u76EE",
  closed: "\u65E0 closed \u6761\u76EE",
  all: "\u65E0\u6761\u76EE"
};
function executeList(params = {}, cwd) {
  const scope = params.scope === "global" || params.scope === "project" ? params.scope : "all";
  const status = ["open", "available", "in_progress", "closed", "all"].includes(params.status ?? "") ? params.status : "open";
  const dirs = scope === "all" ? [
    { scope: "project", dir: resolveBacklogDir("project", cwd) },
    { scope: "global", dir: resolveBacklogDir("global", cwd) }
  ] : [{ scope, dir: resolveBacklogDir(scope, cwd) }];
  const lines = [];
  let total = 0;
  for (const { scope: dirScope, dir } of dirs) {
    const { entries, skipped } = readEntries(dir);
    const filtered = entries.filter((e) => matchesStatus(e, status));
    total += filtered.length;
    if (filtered.length > 0) {
      lines.push(`## ${scopeLabel(dirScope)}\u5C42\uFF08${dir}\uFF09`);
      for (const e of filtered) {
        lines.push(
          `- ${e.fileName}${entryFlag(e, dir)} \u2014 ${e.what}\uFF5C\u6D89\u53CA: ${e.anchors.replace(/\s*\n+\s*/g, " ")}`
        );
      }
      if (skipped.length > 0) {
        lines.push(`  \u26A0\uFE0F ${skipped.length} \u4E2A\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25\u5DF2\u8DF3\u8FC7\uFF1A${skipped.join("\u3001")}`);
      }
      lines.push("");
    } else if (skipped.length > 0) {
      lines.push(
        `## ${scopeLabel(dirScope)}\u5C42\uFF08${dir}\uFF09
  \u26A0\uFE0F ${skipped.length} \u4E2A\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25\u5DF2\u8DF3\u8FC7\uFF1A${skipped.join("\u3001")}
`
      );
    }
  }
  if (total === 0) {
    const statusDesc = EMPTY_STATUS_DESC[status];
    const scopeDesc = scope === "all" ? "\uFF08\u5168\u5C40\u4E0E\u9879\u76EE\u5C42\u5747\u5DF2\u68C0\u67E5\uFF09" : `\uFF08${scopeLabel(scope)}\u5C42\uFF09`;
    const disclosure = lines.join("\n").trim();
    return {
      content: [
        {
          type: "text",
          text: `backlog ${statusDesc}${scopeDesc}\u3002\u6302\u8D26\u7528 backlog_add\u3002` + (disclosure ? `

${disclosure}` : "")
        }
      ],
      details: { total: 0, scope, status }
    };
  }
  return {
    content: [{ type: "text", text: `\u5171 ${total} \u6761\uFF1A

${lines.join("\n").trim()}` }],
    details: { total, scope, status }
  };
}
export {
  executeAdd,
  executeClose,
  executeDelete,
  executeEdit,
  executeList,
  readEntries,
  resolveBacklogDir
};
