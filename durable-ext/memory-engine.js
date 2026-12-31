// ../pi-memory/lib/memory-update.ts
import * as fs4 from "node:fs";
import * as path5 from "node:path";

// ../pi-memory/lib/conflict-detect.ts
import * as fs2 from "node:fs";
import * as path3 from "node:path";

// ../pi-memory/lib/memory-parser.ts
import * as fs from "node:fs";
import * as path from "node:path";
function parseFileName(fileName) {
  if (fileName == null) return { topic: "", keywords: [] };
  const base = fileName.replace(/\.md$/, "");
  const idx = base.indexOf("--");
  if (idx === -1) {
    return { topic: base, keywords: [] };
  }
  const topic = base.substring(0, idx);
  const kwStr = base.substring(idx + 2);
  const keywords = kwStr ? kwStr.split(",") : [];
  return { topic, keywords };
}
function parseKwSegments(fileName) {
  const base = fileName.replace(/\.md$/, "");
  const kwPart = base.split("--")[1] ?? "";
  return kwPart ? kwPart.split(",") : [];
}
function scanMemoryDir(dir, scope) {
  const entries = [];
  if (!fs.existsSync(dir)) return entries;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").sort();
  for (const file of files) {
    const filePath = path.join(dir, file);
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split("\n").length;
      const titleLine = content.split("\n").find((l) => l.startsWith("# "));
      const description = titleLine?.replace(/^#\s+/, "") || "";
      const parsed = parseFileName(file);
      entries.push({
        name: file.replace(".md", ""),
        file,
        description,
        lines,
        scope,
        topic: parsed.topic,
        keywords: parsed.keywords
      });
    } catch {
      entries.push({
        name: file.replace(".md", ""),
        file,
        description: "(\u8BFB\u53D6\u5931\u8D25)",
        lines: 0,
        scope,
        topic: parseFileName(file).topic,
        keywords: parseFileName(file).keywords
      });
    }
  }
  return entries;
}

// ../pi-memory/lib/types.ts
import { homedir } from "node:os";
import * as path2 from "node:path";
var AGENT_DIR = path2.join(homedir(), ".pi/agent");
var MAX_FILE_LINES = 200;
var MAX_MERGED_LINES = MAX_FILE_LINES * 2;
var HARD_FILE_LIMIT = 80;
var SOFT_FILE_LIMIT = 25;
var HINT_FILE_LIMIT = 20;

// ../pi-memory/lib/tool-shared.ts
function reject(text) {
  return { content: [{ type: "text", text }], details: {} };
}
function parseScope(scope) {
  return scope === "L1" ? "L1" : "L2";
}
function formatConflictList(conflicts) {
  return conflicts.map((c) => `  - ${c.name} (${c.reason})`).join("\n");
}
var MAX_CONTENT_BYTES = 5e4;
function checkContentLimits(content) {
  const contentBytes = Buffer.byteLength(content, "utf-8");
  if (contentBytes > MAX_CONTENT_BYTES) {
    return `\u274C \u5185\u5BB9 ${(contentBytes / 1024).toFixed(1)}KB \u8D85\u8FC7 ${MAX_CONTENT_BYTES / 1e3}KB \u9650\u5236`;
  }
  const contentLines = content.split("\n").length;
  if (contentLines > MAX_FILE_LINES) {
    return `\u274C \u5185\u5BB9 ${contentLines} \u884C\uFF0C\u8D85\u8FC7 ${MAX_FILE_LINES} \u884C\u786C\u9650\u5236\uFF0C\u8BF7\u7CBE\u7B80\u6216\u62C6\u5206\u540E\u91CD\u8BD5`;
  }
  return null;
}

// ../pi-memory/lib/conflict-detect.ts
function detectConflicts(dir, newFileName, newParsed) {
  const results = [];
  const newKeywords = new Set(newParsed.keywords);
  const newTopic = newParsed.topic;
  for (const f of fs2.readdirSync(dir)) {
    if (!f.endsWith(".md") || f === "MEMORY.md" || f === newFileName) continue;
    const existing = parseFileName(f);
    if (!existing) continue;
    if (existing.topic === newTopic) {
      const lines = fs2.readFileSync(path3.join(dir, f), "utf-8").split("\n").length;
      results.push({ name: f, reason: `\u540Ctopic, ${lines}\u884C` });
      continue;
    }
    const overlap = existing.keywords.filter(
      (k) => newKeywords.has(k)
    ).length;
    if (overlap >= 3) {
      const lines = fs2.readFileSync(path3.join(dir, f), "utf-8").split("\n").length;
      results.push({ name: f, reason: `${overlap}\u5173\u952E\u8BCD\u91CD\u53E0, ${lines}\u884C` });
    }
  }
  return results;
}
function formatConflictReport(conflicts) {
  if (conflicts.length === 0) return "";
  const conflictList = formatConflictList(conflicts);
  return `

\u26A0\uFE0F \u8BED\u4E49\u51B2\u7A81\u5019\u9009\uFF08\u7F16\u8F91\u5DF2\u843D\u76D8\uFF0C\u4EC5\u62A5\u544A\u4E0D\u963B\u65AD\uFF0C\u5EFA\u8BAE\u6574\u7406\uFF09\uFF1A
${conflictList}`;
}

// ../pi-memory/lib/overwrite-diff.ts
var OVERWRITE_HINT_MIN_LINES = 5;
var OVERWRITE_HINT_RATIO = 0.3;
var OVERWRITE_HINT_TEXT = "\u5927\u89C4\u6A21\u91CD\u5199\u68C0\u6D4B\u5230\uFF0C\u5C40\u90E8\u7CBE\u786E\u4FEE\u6539\u4F18\u5148\u4F7F\u7528 memory_edit";
function toLineSet(content) {
  const lines = /* @__PURE__ */ new Set();
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") lines.add(trimmed);
  }
  return lines;
}
function computeOverwriteDiff(oldContent, newContent) {
  const oldSet = toLineSet(oldContent);
  const newSet = toLineSet(newContent);
  let removedLines = 0;
  for (const line of oldSet) {
    if (!newSet.has(line)) removedLines++;
  }
  let addedLines = 0;
  for (const line of newSet) {
    if (!oldSet.has(line)) addedLines++;
  }
  return { removedLines, addedLines };
}
function buildOverwriteSummary(diff, oldLineCount) {
  const summary = `\u672C\u6B21\u8986\u5199\u76F8\u5BF9\u539F\u6587 -${diff.removedLines} \u884C / +${diff.addedLines} \u884C`;
  const ratio = oldLineCount > 0 ? diff.removedLines / oldLineCount : 0;
  if (diff.removedLines >= OVERWRITE_HINT_MIN_LINES && ratio >= OVERWRITE_HINT_RATIO) {
    return `${summary}

\u26A0\uFE0F ${OVERWRITE_HINT_TEXT}`;
  }
  return summary;
}
function summarizeOverwrite(oldContent, newContent) {
  return buildOverwriteSummary(computeOverwriteDiff(oldContent, newContent), oldContent.split("\n").length);
}

// ../pi-memory/lib/writer.ts
import * as fs3 from "node:fs";
import * as path4 from "node:path";

// ../pi-memory/lib/word-entry.ts
var FACETS = /* @__PURE__ */ new Set(["tech", "domain", "entity", "behavior", "pitfall"]);
var FACET_ALT = [...FACETS].join("|");
var FACET_FILENAME_PREFIX = new RegExp(`^(${FACET_ALT})-`, "i");
var FACET_FM_PREFIX = new RegExp(`^(${FACET_ALT}):`, "i");
var SYN_SPLIT = /[=|]/;
function legacy(raw) {
  return { facet: null, word: raw, forms: [raw] };
}
function parseWordEntry(raw, origin) {
  const s = raw.trim();
  const m = s.match(origin === "filename" ? FACET_FILENAME_PREFIX : FACET_FM_PREFIX);
  if (!m) return legacy(s);
  const facet = m[1].toLowerCase();
  const parts = s.slice(m[0].length).split(SYN_SPLIT).map((p) => p.trim()).filter(Boolean);
  const word = parts[0];
  if (!word) return legacy(s);
  const synonyms = [];
  for (const syn of parts.slice(1)) {
    const sm = syn.match(FACET_FILENAME_PREFIX) ?? syn.match(FACET_FM_PREFIX);
    if (sm) {
      if (sm[1].toLowerCase() !== facet) return legacy(s);
      const stripped = syn.slice(sm[0].length);
      if (stripped) synonyms.push(stripped);
    } else {
      synonyms.push(syn);
    }
  }
  return { facet, word, forms: [word, ...synonyms] };
}
function facetOrigin(s) {
  const lower = s.toLowerCase();
  for (const f of FACETS) {
    if (lower.startsWith(f + "-")) return "filename";
    if (lower.startsWith(f + ":")) return "frontmatter";
  }
  return null;
}

// ../pi-memory/lib/filename-rules.ts
var MAX_KW_COUNT = 5;
var FACET_LIST = [...FACETS].join(" / ");
var PREFIXISH = /^[A-Za-z][A-Za-z0-9]*[-:]/;
var RETRY_HINT = `\u53D7\u63A7\u4E94\u7C7B\uFF1A${FACET_LIST}\u3002kw \u8BF7\u6539\u5199\u4E3A \`facet-\u4E3B\u8BCD\`\uFF08\u5982 \`tech-duckdb\`\uFF09\u6216\u540C\u4E49 \`facet-\u4E3B\u8BCD=\u540C\u4E49\`\uFF08\u5982 \`domain-\u5B50\u4EE3\u7406=subagent\`\uFF09\u540E\u91CD\u8BD5\u3002`;
function checkKwCount(keywords) {
  const count = keywords.filter((k) => k.trim() !== "").length;
  if (count > MAX_KW_COUNT) {
    return [
      `\u274C kw \u6BB5 ${count} \u6761\u8D85\u8FC7\u4E0A\u9650 ${MAX_KW_COUNT} \u2014 \u6BCF\u6587\u4EF6\u6700\u591A ${MAX_KW_COUNT} \u4E2A\u5173\u952E\u8BCD\u6761\u76EE\u3002`,
      RETRY_HINT
    ].join("\n");
  }
  return null;
}
function checkKwPrefix(keywords) {
  for (const raw of keywords) {
    const kw = raw.trim();
    if (!kw) continue;
    if (!PREFIXISH.test(kw)) {
      return [
        `\u274C \u5173\u952E\u8BCD\u300C${kw}\u300D\u7F3A\u5C11 facet \u524D\u7F00 \u2014 kw \u6BB5\u6BCF\u4E00\u6761\u76EE\u5FC5\u987B\u5E26\u53D7\u63A7\u524D\u7F00\uFF08\u5168\u7F3A\u4E0E\u6DF7\u5408\u5F62\u6001\u540C\u6837\u62D2\u7EDD\uFF09\u3002`,
        RETRY_HINT
      ].join("\n");
    }
  }
  return null;
}
function checkTopicAscii(topic) {
  if (!/^[\x00-\x7F]*$/.test(topic)) {
    return [
      `\u274C topic \u6BB5\u300C${topic}\u300D\u542B\u975E ASCII \u5B57\u7B26 \u2014 topic \u6BB5\u4E0D\u63A5\u53D7\u4E2D\u6587\u7B49\u975E ASCII \u5B57\u7B26\u3002`,
      `\u8BF7\u6539\u7528\u82F1\u6587 topic\uFF08ASCII \u5B57\u6BCD/\u6570\u5B57/\`-\`/\`_\` \u5747\u53EF\uFF09\u540E\u91CD\u8BD5\u3002${RETRY_HINT}`
    ].join("\n");
  }
  return null;
}
function checkFilenameRules(parsed) {
  return checkKwCount(parsed.keywords) ?? checkKwPrefix(parsed.keywords) ?? checkTopicAscii(parsed.topic);
}

// ../pi-memory/lib/writer.ts
function rebuildIndex(targetDir, indexPath, scope) {
  const entries = scanMemoryDir(targetDir, scope);
  if (entries.length === 0) {
    if (fs3.existsSync(indexPath)) {
      fs3.writeFileSync(indexPath, "", "utf-8");
    }
    return;
  }
  const scopeTitle = scope === "L1" ? "Global Memory Index (L1)" : "Project Memory Index (L2)";
  const lines = [
    `# ${scopeTitle}`,
    "",
    "> \u81EA\u52A8\u751F\u6210 \u2014 \u5217\u51FA\u6240\u6709\u8BB0\u5FC6\u6587\u4EF6\u53CA\u5176\u5173\u952E\u8BCD\u6458\u8981\uFF1B\u300C\u6587\u4EF6\u300D\u5217\u4E3A\u5B9E\u9645\u6587\u4EF6\u540D\uFF08topic--kws.md\uFF09\uFF0C\u53EF\u76F4\u63A5 read",
    "",
    `## \u6587\u4EF6\u6E05\u5355 (${entries.length})`,
    "",
    "| # | \u6587\u4EF6 | \u5173\u952E\u8BCD |",
    "|---|------|--------|"
  ];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const kws = e.keywords.join(", ") || "";
    lines.push(`| ${i + 1} | ${e.file} | ${kws} |`);
  }
  lines.push("");
  fs3.mkdirSync(path4.dirname(indexPath), { recursive: true });
  fs3.writeFileSync(indexPath, lines.join("\n"), "utf-8");
}
function facetError(kw, prefix) {
  return [
    `\u274C \u5173\u952E\u8BCD\u300C${kw}\u300D\u7684 facet \u524D\u7F00\u300C${prefix}\u300D\u4E0D\u5728\u53D7\u63A7\u4E94\u7C7B\uFF1A${FACET_LIST}\u3002`,
    "\u8BF7\u6539\u5199\u4E3A\u53D7\u63A7 facet \u524D\u7F00\uFF08\u6587\u4EF6\u540D\u5F62 `facet-\u4E3B\u8BCD`\uFF0C\u540C\u4E49 `facet-\u4E3B\u8BCD=\u540C\u4E49`\uFF09\u540E\u91CD\u8BD5\u3002",
    "\u6CE8\u610F\uFF1A`:` \u4E0E `|` \u5728\u6587\u4EF6\u540D\u4E2D\u975E\u6CD5\uFF08NTFS \u62D2\u7EDD\u5199\u5165\u6216 ADS \u9759\u9ED8\u4E22\u5931\uFF09\uFF0Cfacet \u524D\u7F00\u8BF7\u7528 `-` \u5F62\u3002"
  ].join("\n");
}
function charError(kw, ch) {
  return [
    `\u274C \u5173\u952E\u8BCD\u300C${kw}\u300D\u542B\u6587\u4EF6\u540D\u975E\u6CD5\u5B57\u7B26 \`${ch}\`\uFF08NTFS \u4F1A\u62D2\u7EDD\u5199\u5165\u6216 ADS \u9759\u9ED8\u4E22\u5931\uFF09\u3002`,
    "\u6587\u4EF6\u540D\u5F62\u8BF7\u7528 `facet-\u4E3B\u8BCD`\uFF0C\u540C\u4E49\u5206\u9694\u7528 `=`\uFF08\u5982 `tech-duckdb=duck`\uFF09\u540E\u91CD\u8BD5\u3002"
  ].join("\n");
}
function checkKeywordFacets(parsed) {
  for (const raw of parsed.keywords) {
    const kw = raw.trim();
    if (!kw) continue;
    if (kw.includes("|")) return charError(kw, "|");
    if (kw.includes(":")) {
      if (facetOrigin(kw) === "frontmatter")
        return charError(kw, ":");
      const m2 = kw.match(PREFIXISH);
      if (m2) return facetError(kw, m2[0].slice(0, -1));
      return charError(kw, ":");
    }
    const m = kw.match(PREFIXISH);
    if (m) {
      if (facetOrigin(kw) === "filename") continue;
      return facetError(kw, m[0].slice(0, -1));
    }
  }
  return checkFilenameRules(parsed);
}

// ../pi-memory/node_modules/@pi-atelier/shared-utils/src/file-lock.ts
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

// ../pi-memory/lib/write-lock.ts
function withWriteToolLocks(targetLockPaths, indexPath, fn) {
  const targets = [...new Set(targetLockPaths)].sort();
  const lockPaths = [...targets, indexPath];
  const run = (i) => i === lockPaths.length ? fn() : withFileLock(lockPaths[i], () => run(i + 1));
  return run(0);
}
function withIndexLock(indexPath, fn) {
  return withFileLock(indexPath, fn);
}
function lockTimeoutResult(fileName) {
  return {
    content: [
      {
        type: "text",
        text: `\u274C \u5199\u5165\u5931\u8D25: ${fileName} \u2014 \u5176\u4ED6\u4F1A\u8BDD\u6B63\u5728\u5199\u5165\u8BE5\u8BB0\u5FC6\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`
      }
    ],
    details: {},
    isError: true
  };
}

// ../pi-memory/lib/memory-update.ts
function resolveTargets(effectiveScope, cwd) {
  return effectiveScope === "L1" ? {
    targetDir: path5.join(AGENT_DIR, "memory"),
    indexPath: path5.join(AGENT_DIR, "MEMORY.md")
  } : {
    targetDir: path5.join(cwd, ".pi", "memory"),
    indexPath: path5.join(cwd, ".pi", "memory", "MEMORY.md")
  };
}
function sanitizeFileName(rawName) {
  const fileName = `${rawName.replace(/\.md$/, "")}.md`;
  if (fileName.includes("/") || fileName.includes("\\")) return null;
  return fileName;
}
function countMemoryFiles(targetDir) {
  return fs4.existsSync(targetDir) ? fs4.readdirSync(targetDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").length : 0;
}
function checkTotalLimit(effectiveScope, totalFiles, isOverwrite) {
  const effectiveTotal = isOverwrite ? totalFiles : totalFiles + 1;
  if (effectiveTotal > HARD_FILE_LIMIT) {
    return `\u274C ${effectiveScope} \u8BB0\u5FC6\u6587\u4EF6\u5DF2\u8FBE ${totalFiles} \u4E2A\uFF08\u786C\u9650\u5236 ${HARD_FILE_LIMIT}\uFF09\uFF0C\u62D2\u7EDD\u5199\u5165\u3002\u8BF7\u5148\u7528 memory_index \u67E5\u770B\uFF0C\u5408\u5E76/\u5220\u9664\u540E\u91CD\u8BD5\u3002`;
  }
  return null;
}
function buildConflictMessage(targetDir, fileName, parsed) {
  if (!fs4.existsSync(targetDir)) return null;
  const conflicts = detectConflicts(targetDir, fileName, parsed);
  if (conflicts.length === 0) return null;
  const conflictList = formatConflictList(conflicts);
  return [
    `\u274C \u68C0\u6D4B\u5230\u76F8\u5173\u8BB0\u5FC6\uFF0C\u62D2\u7EDD\u5199\u5165\u3002\u8BF7\u5148\u5904\u7406\u51B2\u7A81\uFF1A`,
    ``,
    conflictList,
    ``,
    `\u5904\u7406\u65B9\u6CD5\uFF08\u6309\u4F18\u5148\u7EA7\uFF09\uFF1A`,
    `1. \u5408\u5E76\uFF1A\u5185\u5BB9\u4E92\u8865 \u2192 \u8BFB\u53D6\u6240\u6709\u51B2\u7A81\u6587\u4EF6 \u2192 \u6574\u5408\u4E3A\u4E00\u4EFD \u2192 \u7528 memory_update \u8986\u76D6\u5176\u4E2D\u4E00\u4E2A\u7684\u6587\u4EF6\u540D \u2192 \u5220\u9664\u5176\u4F59\u6587\u4EF6`,
    `2. \u53D6\u4EE3\uFF1A\u65B0\u5185\u5BB9\u5B8C\u5168\u8986\u76D6\u65E7\u7ED3\u8BBA \u2192 \u6539\u7528\u51B2\u7A81\u6587\u4EF6\u7684\u6587\u4EF6\u540D\u5199\u5165\uFF08\u8986\u76D6\uFF09\uFF0C\u4E0D\u8981\u65B0\u5EFA`,
    `3. \u786E\u8BA4\u4E0D\u76F8\u5173 \u2192 \u5728 fileName \u4E2D\u8C03\u6574 topic \u6216\u5173\u952E\u8BCD\u4F7F\u91CD\u53E0 < 3\uFF0C\u518D\u91CD\u8BD5`,
    ``,
    `\u26A0\uFE0F \u4E0D\u5141\u8BB8\u65E0\u89C6\u6B64\u63D0\u793A\u3002\u5FC5\u987B\u5904\u7406\u51B2\u7A81\u540E\u624D\u80FD\u5199\u5165\u3002`
  ].join("\n");
}
function buildSuccessMessage(opts) {
  const action = opts.isOverwrite ? "\u8986\u76D6" : "\u65B0\u5EFA";
  const overwriteSection = opts.overwriteSummary ? `
${opts.overwriteSummary}` : "";
  const totalWarning = opts.totalFiles > SOFT_FILE_LIMIT ? `
\u26A0\uFE0F ${opts.effectiveScope} \u8BB0\u5FC6\u6587\u4EF6 ${opts.totalFiles} \u4E2A\uFF0C\u63A5\u8FD1 ${HARD_FILE_LIMIT} \u786C\u9650\u5236\uFF0C\u8BF7\u5C3D\u5FEB\u6E05\u7406\u5408\u5E76` : opts.totalFiles > HINT_FILE_LIMIT ? `
\u{1F4A1} ${opts.effectiveScope} \u8BB0\u5FC6\u6587\u4EF6 ${opts.totalFiles} \u4E2A\uFF0C\u6CE8\u610F\u63A7\u5236\u6570\u91CF` : "";
  return `\u2705 ${action}: ${opts.fileName} (${opts.contentLines} \u884C)${overwriteSection}${totalWarning}`;
}
function executeMemoryUpdate(params, cwd) {
  const effectiveScope = parseScope(params.scope);
  const { targetDir, indexPath } = resolveTargets(effectiveScope, cwd);
  fs4.mkdirSync(targetDir, { recursive: true });
  const fileName = sanitizeFileName(params.fileName);
  if (fileName === null) return reject("\u274C \u6587\u4EF6\u540D\u4E0D\u5141\u8BB8\u5305\u542B\u8DEF\u5F84\u5206\u9694\u7B26");
  const filePath = path5.join(targetDir, fileName);
  const parsed = parseFileName(fileName);
  const facetError2 = checkKeywordFacets(parsed);
  if (facetError2 != null) return reject(facetError2);
  try {
    return withWriteToolLocks([filePath], indexPath, () => {
      const isOverwrite = fs4.existsSync(filePath);
      const contentError = checkContentLimits(params.content);
      if (contentError) return reject(contentError);
      const contentLines = params.content.split("\n").length;
      const totalFiles = countMemoryFiles(targetDir);
      const totalError = checkTotalLimit(effectiveScope, totalFiles, isOverwrite);
      if (totalError) return reject(totalError);
      const conflictMessage = buildConflictMessage(targetDir, fileName, parsed);
      if (conflictMessage) return reject(conflictMessage);
      const overwriteSummary = isOverwrite ? summarizeOverwrite(fs4.readFileSync(filePath, "utf-8"), params.content) : void 0;
      fs4.writeFileSync(filePath, params.content, "utf-8");
      rebuildIndex(targetDir, indexPath, effectiveScope);
      return {
        content: [
          {
            type: "text",
            text: buildSuccessMessage({
              fileName,
              contentLines,
              effectiveScope,
              totalFiles,
              isOverwrite,
              overwriteSummary
            })
          }
        ],
        details: {}
      };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(fileName);
    throw err;
  }
}

// ../pi-memory/lib/memory-edit.ts
import * as fs5 from "node:fs";
import * as path6 from "node:path";

// ../pi-memory/lib/memory-target.ts
function resolveMemoryTarget(rawName) {
  if (typeof rawName !== "string" || rawName.trim() === "" || rawName.includes("..")) {
    return {
      fileName: "",
      error: `\u274C \u6587\u4EF6\u540D\u5B89\u5168\u6821\u9A8C\u5931\u8D25\uFF1A\u76EE\u6807\u987B\u4E3A\u8BB0\u5FC6\u76EE\u5F55\u5185\u7684 .md \u6587\u4EF6\uFF08\u62D2\u7EDD\u8DEF\u5F84\u5206\u9694\u7B26\u4E0E ".."\uFF09\uFF1A${rawName}`
    };
  }
  const fileName = sanitizeFileName(rawName);
  if (fileName == null) {
    return {
      fileName: "",
      error: `\u274C \u6587\u4EF6\u540D\u5B89\u5168\u6821\u9A8C\u5931\u8D25\uFF1A\u76EE\u6807\u987B\u4E3A\u8BB0\u5FC6\u76EE\u5F55\u5185\u7684 .md \u6587\u4EF6\uFF08\u62D2\u7EDD\u8DEF\u5F84\u5206\u9694\u7B26\u4E0E ".."\uFF09\uFF1A${rawName}`
    };
  }
  if (fileName.toUpperCase() === "MEMORY.MD") {
    return {
      fileName,
      error: "\u274C \u7D22\u5F15\u6587\u4EF6 MEMORY.md \u4E0D\u53EF\u4F5C\u4E3A\u8BB0\u5FC6\u6587\u4EF6\u64CD\u4F5C\uFF08\u81EA\u52A8\u751F\u6210\u7684\u7D22\u5F15\uFF0C\u975E\u8BB0\u5FC6\u5185\u5BB9\uFF09"
    };
  }
  return { fileName, error: null };
}

// ../pi-memory/lib/memory-edit.ts
async function executeMemoryEdit(params, cwd) {
  const effectiveScope = parseScope(params.scope);
  if (params.oldText == null || params.oldText === "") {
    return reject("\u274C oldText \u4E0D\u80FD\u4E3A\u7A7A\uFF08\u987B\u4E3A\u6587\u4EF6\u4E2D\u5DF2\u5B58\u5728\u7684\u7CBE\u786E\u6587\u672C\uFF0C\u4E0D\u505A\u6A21\u7CCA\u5339\u914D\uFF09\u3002");
  }
  const target = resolveMemoryTarget(params.fileName);
  if (target.error != null) return reject(target.error);
  const { targetDir, indexPath } = resolveTargets(effectiveScope, cwd);
  const targetPath = path6.join(targetDir, target.fileName);
  const targetMissing = () => reject(`\u274C \u76EE\u6807\u4E0D\u5B58\u5728: ${target.fileName}\uFF08${effectiveScope}\uFF09\u3002\u65B0\u5EFA\u8BB0\u5FC6\u8BF7\u7528 memory_update\u3002`);
  if (!fs5.existsSync(path6.dirname(targetPath))) return targetMissing();
  try {
    return withWriteToolLocks([targetPath], indexPath, () => {
      if (!fs5.existsSync(targetPath)) return targetMissing();
      const content = fs5.readFileSync(targetPath, "utf-8");
      const occurrences = content.split(params.oldText).length - 1;
      if (occurrences === 0) {
        return reject(
          `\u274C oldText \u5728 ${target.fileName} \u4E2D\u672A\u627E\u5230\uFF08\u987B\u4E3A\u6587\u4EF6\u4E2D\u5DF2\u5B58\u5728\u7684\u7CBE\u786E\u6587\u672C\uFF0C\u4E0D\u505A\u6A21\u7CCA\u5339\u914D\uFF09\u3002\u8BF7\u5148 read \u6838\u5BF9\u539F\u6587\uFF0C\u6216\u6539\u7528 memory_update \u5168\u91CF\u91CD\u5199\u3002`
        );
      }
      if (occurrences > 1) {
        return reject(
          `\u274C oldText \u975E\u552F\u4E00\uFF08\u5728 ${target.fileName} \u4E2D\u51FA\u73B0 ${occurrences} \u5904\uFF0C\u987B\u552F\u4E00\u7CBE\u786E\u547D\u4E2D\uFF09\u3002\u8BF7\u6269\u5927\u5F15\u7528\u7247\u6BB5\u786E\u4FDD\u552F\u4E00\uFF0C\u6216\u6539\u7528 memory_update \u5168\u91CF\u91CD\u5199\u3002`
        );
      }
      const updated = content.replace(params.oldText, () => params.newText);
      const lines = updated.split("\n").length;
      const contentError = checkContentLimits(updated);
      if (contentError) {
        return reject(contentError);
      }
      fs5.writeFileSync(targetPath, updated, "utf-8");
      const conflicts = detectConflicts(
        targetDir,
        target.fileName,
        parseFileName(target.fileName)
      );
      const text = `\u2705 \u5DF2\u7F16\u8F91\u8BB0\u5FC6: ${target.fileName} (\u66FF\u6362 1 \u5904, \u5171 ${lines} \u884C, ${effectiveScope})` + formatConflictReport(conflicts);
      return { content: [{ type: "text", text }], details: {} };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(target.fileName);
    throw err;
  }
}

// ../pi-memory/lib/memory-delete.ts
import * as fs6 from "node:fs";
import * as path7 from "node:path";
async function executeMemoryDelete(params, cwd) {
  const effectiveScope = parseScope(params.scope);
  const target = resolveMemoryTarget(params.fileName);
  if (target.error != null) return reject(target.error);
  const { targetDir, indexPath } = resolveTargets(effectiveScope, cwd);
  const targetPath = path7.join(targetDir, target.fileName);
  const targetMissing = () => reject(`\u274C \u76EE\u6807\u4E0D\u5B58\u5728: ${target.fileName}\uFF08${effectiveScope}\uFF0C\u65E0\u9700\u5220\u9664\uFF09`);
  if (!fs6.existsSync(path7.dirname(targetPath))) return targetMissing();
  try {
    return withWriteToolLocks([targetPath], indexPath, () => {
      if (!fs6.existsSync(targetPath)) return targetMissing();
      const lines = fs6.readFileSync(targetPath, "utf-8").split("\n").length;
      fs6.unlinkSync(targetPath);
      rebuildIndex(targetDir, indexPath, effectiveScope);
      const remaining = countMemoryFiles(targetDir);
      const text = `\u2705 \u5DF2\u5220\u9664\u8BB0\u5FC6: ${target.fileName} (\u5171 ${lines} \u884C, ${effectiveScope})
\u2705 MEMORY.md \u7D22\u5F15\u5DF2\u540C\u6B65 (\u5269\u4F59 ${remaining} \u4E2A\u8BB0\u5FC6\u6587\u4EF6)`;
      return { content: [{ type: "text", text }], details: {} };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(target.fileName);
    throw err;
  }
}

// ../pi-memory/lib/memory-rename.ts
import * as fs7 from "node:fs";
import * as path8 from "node:path";
function isSameDir(a, b) {
  if (path8.relative(a, b) === "") return true;
  return a.toLowerCase() === b.toLowerCase();
}
async function executeMemoryRename(params, cwd) {
  const fromScope = parseScope(params.scope);
  const toScope = params.toScope === "L1" || params.toScope === "L2" ? params.toScope : fromScope;
  const fromT = resolveMemoryTarget(params.from);
  if (fromT.error != null) return reject(fromT.error);
  const toT = resolveMemoryTarget(params.to);
  if (toT.error != null) return reject(toT.error);
  const fromDir = resolveTargets(fromScope, cwd).targetDir;
  const toResolved = resolveTargets(toScope, cwd);
  const toDir = toResolved.targetDir;
  const indexPath = toResolved.indexPath;
  const crossLayerMsg = `\u274C \u4E0D\u652F\u6301\u8DE8\u5C42\u79FB\u52A8: ${fromT.fileName} (${fromScope}) \u2192 ${toT.fileName} (${toScope})\u3002\u540C\u5C42\u9650\u5B9A L1\u2192L1 / L2\u2192L2\uFF1B\u8DE8\u5C42\u91CD\u7EC4\u8BF7\u7528 memory_delete + memory_update\uFF08\u5185\u5BB9\u539F\u6837\u5199\u5165\u76EE\u6807\u5C42\uFF09\u3002`;
  if (!isSameDir(fromDir, toDir)) return reject(crossLayerMsg);
  const parsedTo = parseFileName(toT.fileName);
  const facetCheck = checkKeywordFacets(parsedTo);
  if (facetCheck != null) return reject(facetCheck);
  const fromPath = path8.join(fromDir, fromT.fileName);
  const toPath = path8.join(toDir, toT.fileName);
  const fromMissing = () => reject(`\u274C \u6E90\u6587\u4EF6\u4E0D\u5B58\u5728: ${fromT.fileName}\uFF08${fromScope}\uFF09`);
  if (!fs7.existsSync(path8.dirname(fromPath))) return fromMissing();
  try {
    return withWriteToolLocks([fromPath, toPath], indexPath, () => {
      if (!fs7.existsSync(fromPath)) return fromMissing();
      if (fs7.existsSync(toPath)) {
        return reject(
          `\u274C \u76EE\u6807\u6587\u4EF6\u5DF2\u5B58\u5728: ${toT.fileName}\uFF08${toScope}\uFF09\u2014 \u91CD\u547D\u540D\u4E0D\u8986\u76D6\u65E2\u6709\u6587\u4EF6\uFF1B\u82E5\u8981\u5408\u5E76\u5185\u5BB9\u8BF7\u7528 memory_update`
        );
      }
      const conflicts = detectConflicts(toDir, toT.fileName, parsedTo).filter(
        (c) => c.name !== fromT.fileName
      );
      if (conflicts.length > 0) {
        const conflictList = formatConflictList(conflicts);
        return reject(
          `\u274C \u6539\u540D\u88AB\u62D2\u7EDD\uFF08\u4E0E\u65E2\u6709\u6587\u4EF6\u8BED\u4E49\u51B2\u7A81\uFF0C\u539F\u6587\u4EF6\u4FDD\u6301\u4E0D\u53D8\uFF09\uFF1A
${conflictList}
\u8BF7\u6539\u7528\u5408\u5E76\uFF08memory_update \u6574\u7406\u5185\u5BB9\u540E memory_delete \u5197\u4F59\u6587\u4EF6\uFF09\u6216\u76F4\u63A5 memory_delete\u3002`
        );
      }
      fs7.renameSync(fromPath, toPath.replace(/\\/g, "/"));
      rebuildIndex(toDir, indexPath, toScope);
      const remaining = countMemoryFiles(toDir);
      const text = `\u2705 \u5DF2\u91CD\u547D\u540D: ${fromT.fileName} \u2192 ${toT.fileName} (${toScope})
\u2705 MEMORY.md \u7D22\u5F15\u5DF2\u540C\u6B65 (${remaining} \u4E2A\u8BB0\u5FC6\u6587\u4EF6)`;
      return { content: [{ type: "text", text }], details: {} };
    });
  } catch (err) {
    if (isLockTimeoutError(err)) return lockTimeoutResult(fromT.fileName);
    throw err;
  }
}

// ../pi-memory/lib/memory-dedup.ts
var DEDUP_REPORT_LIMIT = 20;
function normalizeKws(raw) {
  const out = /* @__PURE__ */ new Set();
  for (const k of raw) {
    const s = k.trim().toLowerCase();
    if (s !== "") out.add(parseWordEntry(s, "filename").word);
  }
  return out;
}
function auditNearDuplicates(entries) {
  const items = entries.map((e) => ({
    fileName: e.fileName,
    topic: e.topic,
    kws: normalizeKws(e.keywords)
  }));
  const pairs = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const shared = [...a.kws].filter((w) => b.kws.has(w)).sort();
      const conflict = a.topic === b.topic || shared.length >= 3;
      if (shared.length === 0 && !conflict) continue;
      pairs.push({ fileA: a.fileName, fileB: b.fileName, shared, conflict });
    }
  }
  const pairFreq = /* @__PURE__ */ new Map();
  for (const p of pairs) {
    for (const w of p.shared) pairFreq.set(w, (pairFreq.get(w) ?? 0) + 1);
  }
  const scarcity = (p) => Math.min(...p.shared.map((w) => pairFreq.get(w) ?? 0));
  const byRank = (x, y) => {
    if (x.shared.length !== y.shared.length) {
      return y.shared.length - x.shared.length;
    }
    const d = scarcity(x) - scarcity(y);
    if (d !== 0) return d;
    if (x.fileA !== y.fileA) return x.fileA < y.fileA ? -1 : 1;
    return x.fileB < y.fileB ? -1 : x.fileB > y.fileB ? 1 : 0;
  };
  const conflicts = pairs.filter((p) => p.conflict).sort(byRank);
  const candidates = pairs.filter((p) => !p.conflict).sort(byRank);
  const keptConflicts = conflicts.slice(0, DEDUP_REPORT_LIMIT);
  const keptCandidates = candidates.slice(0, DEDUP_REPORT_LIMIT - keptConflicts.length);
  return {
    conflicts: keptConflicts,
    candidates: keptCandidates,
    total: pairs.length,
    truncated: pairs.length > DEDUP_REPORT_LIMIT
  };
}
function dedupEntriesOf(entries) {
  return entries.map((e) => ({
    fileName: e.file,
    topic: e.topic,
    keywords: parseKwSegments(e.file)
  }));
}
function auditSectionText(scope, entries) {
  const report = auditNearDuplicates(dedupEntriesOf(entries));
  const lines = [`
## \u8FD1\u91CD\u590D\u5BA1\u8BA1 \u2014 ${scope}`];
  const pairText = (p) => {
    const shared = p.shared.length > 0 ? `\u5171\u4EAB kw: ${p.shared.join(", ")}` : "topic \u5168\u7B49";
    return `${p.fileA} \u2194 ${p.fileB}\uFF08${shared}\uFF09`;
  };
  for (const p of report.conflicts) lines.push(`- \u51B2\u7A81\u7EA7\u5F02\u5E38\uFF1A${pairText(p)}`);
  for (const p of report.candidates) lines.push(`- \u8FD1\u91CD\u590D\u5019\u9009\uFF1A${pairText(p)}`);
  if (lines.length === 1) lines.push("\u65E0\u8FD1\u91CD\u590D\u5019\u9009\u3002");
  if (report.truncated) {
    lines.push(
      `\uFF08\u5019\u9009\u603B\u5BF9\u6570 ${report.total}\uFF0C\u5DF2\u622A\u65AD\u4E3A\u524D ${report.conflicts.length + report.candidates.length} \u5BF9\uFF09`
    );
  }
  return lines;
}

// ../pi-memory/lib/memory-inject.ts
import * as fs8 from "node:fs";
import * as path9 from "node:path";
var MAX_MEMORY_LINES = 200;
var MAX_MEMORY_BYTES = 25e3;
function readMemoryFile(filePath) {
  try {
    if (fs8.existsSync(filePath))
      return fs8.readFileSync(filePath, "utf-8").trim();
  } catch {
  }
  return "";
}
function truncateMemory(raw) {
  const lines = raw.split("\n");
  let truncated = lines.length > MAX_MEMORY_LINES ? lines.slice(0, MAX_MEMORY_LINES).join("\n") : raw;
  if (truncated.length > MAX_MEMORY_BYTES) {
    const cutAt = truncated.lastIndexOf("\n", MAX_MEMORY_BYTES);
    truncated = truncated.slice(0, cutAt > 0 ? cutAt : MAX_MEMORY_BYTES);
  }
  if (truncated.length < raw.length) {
    truncated += "\n\n> \u26A0\uFE0F MEMORY.md \u7D22\u5F15\u5DF2\u622A\u65AD\u3002";
  }
  return truncated;
}
function buildMemoryPrompt(globalMemory, projectMemory) {
  const entries = [];
  if (globalMemory) entries.push(globalMemory);
  if (projectMemory) entries.push(projectMemory);
  if (entries.length === 0) return null;
  return `## \u8BB0\u5FC6

${entries.join("\n\n")}`;
}
function resolveMemoryInjection(cwd) {
  const l1Path = path9.join(AGENT_DIR, "MEMORY.md");
  const l2Path = path9.join(cwd, ".pi", "memory", "MEMORY.md");
  const globalMemory = truncateMemory(readMemoryFile(l1Path));
  const projectMemory = truncateMemory(readMemoryFile(l2Path));
  return buildMemoryPrompt(globalMemory, projectMemory);
}
export {
  AGENT_DIR,
  MAX_FILE_LINES,
  auditSectionText,
  executeMemoryDelete,
  executeMemoryEdit,
  executeMemoryRename,
  executeMemoryUpdate,
  isLockTimeoutError,
  rebuildIndex,
  resolveMemoryInjection,
  scanMemoryDir,
  withIndexLock
};
