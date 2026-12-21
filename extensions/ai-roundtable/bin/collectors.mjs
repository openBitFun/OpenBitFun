/**
 * Local token/usage collectors for AI Guild Hub.
 * Zero npm deps — reads on-disk session logs / SQLite only.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";

const HOME = os.homedir();

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function walkFiles(root, { maxDepth = 6, pred, limit = 400 } = {}) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length && out.length < limit) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= limit) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth && !ent.name.startsWith(".") && ent.name !== "node_modules") {
          stack.push({ dir: full, depth: depth + 1 });
        }
      } else if (ent.isFile() && (!pred || pred(full, ent))) {
        out.push(full);
      }
    }
  }
  return out;
}

function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function normalizeModel(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s || s === "openai") return null;
    try {
      const parsed = JSON.parse(s);
      if (parsed?.id) return String(parsed.id);
      if (parsed?.modelID) return String(parsed.modelID);
    } catch {
      /* plain string */
    }
    return s;
  }
  if (typeof raw === "object") {
    return raw.id || raw.modelID || raw.model || raw.name || null;
  }
  return null;
}

function pickCodexUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input_tokens) || 0;
  const cached = Number(usage.cached_input_tokens) || 0;
  const out = Number(usage.output_tokens) || 0;
  const reasoning = Number(usage.reasoning_output_tokens) || 0;
  const total = Number(usage.total_tokens) || 0;
  let tokensIn = input || cached;
  let tokensOut = out + reasoning;
  if (!tokensIn && !tokensOut && total > 0) {
    tokensIn = total;
    tokensOut = 0;
  } else if (!tokensIn && total > tokensOut) {
    tokensIn = total - tokensOut;
  }
  return { tokensIn, tokensOut, total: tokensIn + tokensOut || total };
}

/** Codex Desktop / CLI: ~/.codex/sessions/.../rollout-*.jsonl */
export function collectCodexUsage({ maxFiles = 80 } = {}) {
  const root = path.join(HOME, ".codex", "sessions");
  const files = walkFiles(root, {
    maxDepth: 5,
    pred: (f) => f.endsWith(".jsonl"),
    limit: 500,
  })
    .sort((a, b) => mtimeMs(b) - mtimeMs(a))
    .slice(0, maxFiles);

  let tokensIn = 0;
  let tokensOut = 0;
  let model = null;
  let sessions = 0;

  for (const file of files) {
    let lastUsage = null;
    let fileModel = null;
    let fh;
    try {
      fh = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of fh.split("\n")) {
      if (!line.includes("token") && !line.includes("model")) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = obj.payload || {};
      if (obj.type === "session_meta") {
        fileModel =
          normalizeModel(payload.model) ||
          normalizeModel(payload.active_model) ||
          fileModel;
      }
      const info = payload.info || {};
      const u = info.total_token_usage || info.last_token_usage;
      const picked = pickCodexUsage(u);
      if (picked && picked.total > 0) lastUsage = picked;
      // Some event shapes nest usage differently
      if (!lastUsage && payload.total_token_usage) {
        lastUsage = pickCodexUsage(payload.total_token_usage);
      }
    }
    if (lastUsage) {
      tokensIn += lastUsage.tokensIn;
      tokensOut += lastUsage.tokensOut;
      sessions += 1;
      if (fileModel) model = fileModel;
    } else if (fileModel && !model) {
      model = fileModel;
    }
  }

  return {
    agentId: "codex",
    source: "codex-sessions",
    ok: sessions > 0 || Boolean(model),
    tokensIn,
    tokensOut,
    model: model || "GPT Codex",
    sessions,
    scannedFiles: files.length,
  };
}

/** OpenCode: ~/.local/share/opencode/opencode.db */
export function collectOpenCodeUsage() {
  const dbPath = path.join(HOME, ".local", "share", "opencode", "opencode.db");
  if (!fs.existsSync(dbPath)) {
    return { agentId: "opencode", source: "opencode-db", ok: false, error: "db missing" };
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    const prefer = tables.includes("session_v2") ? "session_v2" : tables.includes("session") ? "session" : null;
    if (!prefer) {
      db.close();
      return { agentId: "opencode", source: "opencode-db", ok: false, error: "no session table" };
    }
    const sum = db
      .prepare(
        `SELECT COALESCE(SUM(tokens_input),0) AS tin,
                COALESCE(SUM(tokens_output),0) AS tout,
                COUNT(*) AS n
         FROM ${prefer}`
      )
      .get();
    const latest = db
      .prepare(
        `SELECT model FROM ${prefer}
         WHERE model IS NOT NULL AND model != ''
         ORDER BY time_updated DESC LIMIT 1`
      )
      .get();
    db.close();
    const model = normalizeModel(latest?.model) || "OpenCode";
    return {
      agentId: "opencode",
      source: "opencode-db",
      ok: true,
      tokensIn: Number(sum?.tin) || 0,
      tokensOut: Number(sum?.tout) || 0,
      model,
      sessions: Number(sum?.n) || 0,
      table: prefer,
    };
  } catch (err) {
    return {
      agentId: "opencode",
      source: "opencode-db",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Claude Code session jsonl under ~/.claude/projects.
 * Not a guild seat by default — returned as source `claude-code` for optional remap.
 */
export function collectClaudeCodeUsage({ maxFiles = 40 } = {}) {
  const root = path.join(HOME, ".claude", "projects");
  const files = walkFiles(root, {
    maxDepth: 4,
    pred: (f) => f.endsWith(".jsonl"),
    limit: 300,
  })
    .sort((a, b) => mtimeMs(b) - mtimeMs(a))
    .slice(0, maxFiles);

  let tokensIn = 0;
  let tokensOut = 0;
  let model = null;
  let hits = 0;

  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // Cap huge files: only scan last ~2MB
    if (text.length > 2_000_000) text = text.slice(-2_000_000);
    for (const line of text.split("\n")) {
      if (!line.includes('"usage"') && !line.includes("input_tokens")) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = obj.message || {};
      const usage = msg.usage || obj.usage;
      if (!usage || typeof usage !== "object") continue;
      const tin =
        (Number(usage.input_tokens) || 0) +
        (Number(usage.cache_creation_input_tokens) || 0) +
        (Number(usage.cache_read_input_tokens) || 0);
      const tout = Number(usage.output_tokens) || 0;
      if (!tin && !tout) continue;
      tokensIn += tin;
      tokensOut += tout;
      hits += 1;
      const m = normalizeModel(msg.model || obj.model);
      if (m) model = m;
    }
  }

  return {
    agentId: null,
    source: "claude-code",
    ok: hits > 0,
    tokensIn,
    tokensOut,
    model: model || "Claude",
    events: hits,
    scannedFiles: files.length,
  };
}

/** Best-effort Antigravity / Gemini local breadcrumbs */
export function collectAntigravityUsage() {
  const report = path.join(
    HOME,
    ".gemini",
    "antigravity",
    "mcp",
    "ai-guild-hub_hub",
    "report_usage.json"
  );
  const data = safeReadJson(report);
  if (!data) {
    return { agentId: "antigravity", source: "gemini-antigravity", ok: false };
  }
  // Shape unknown / tool-call echo — only use if numeric fields present
  const tokensIn = Number(data.tokensIn ?? data.input_tokens ?? data.tokens_in) || 0;
  const tokensOut = Number(data.tokensOut ?? data.output_tokens ?? data.tokens_out) || 0;
  const model = normalizeModel(data.model);
  if (!tokensIn && !tokensOut && !model) {
    return { agentId: "antigravity", source: "gemini-antigravity", ok: false };
  }
  return {
    agentId: "antigravity",
    source: "gemini-antigravity",
    ok: true,
    tokensIn,
    tokensOut,
    model: model || "Gemini",
  };
}

/**
 * Run all collectors and map onto guild agent IDs.
 * Optional remaps: { "claude-code": "openbitfun" }
 */
function emptySlot(id) {
  return { agentId: id, source: "none", ok: false };
}

function newestFile(root, pred) {
  const files = walkFiles(root, { maxDepth: 5, pred, limit: 200 }).sort((a, b) => mtimeMs(b) - mtimeMs(a));
  return files[0] || "";
}

export function detectCodexSession() {
  const file = newestFile(path.join(HOME, ".codex", "sessions"), (f) => f.endsWith(".jsonl"));
  if (!file) return null;
  return { id: path.basename(file, ".jsonl"), branch: null, cwd: path.dirname(file), at: new Date(mtimeMs(file)).toISOString() };
}

export function detectOpenCodeSession() {
  const dbPath = path.join(HOME, ".local", "share", "opencode", "opencode.db");
  if (!fs.existsSync(dbPath)) return null;
  return { id: "opencode.db", branch: null, cwd: path.dirname(dbPath), at: new Date(mtimeMs(dbPath)).toISOString() };
}

/** Adapter registry. Unimplemented seats stay registered and return no usage. */
export const COLLECTORS = [
  { id: "codex", collectUsage: collectCodexUsage, detectLiveSession: detectCodexSession },
  { id: "opencode", collectUsage: collectOpenCodeUsage, detectLiveSession: detectOpenCodeSession },
  { id: "antigravity", collectUsage: collectAntigravityUsage, detectLiveSession: () => null },
  { id: "openbitfun", collectUsage: () => emptySlot("openbitfun"), detectLiveSession: () => null },
  { id: "grok-bot", collectUsage: () => emptySlot("grok-bot"), detectLiveSession: () => null },
  { id: "today", collectUsage: () => emptySlot("today"), detectLiveSession: () => null },
  { id: "muse", collectUsage: () => emptySlot("muse"), detectLiveSession: () => null },
];

export function detectLiveSessions() {
  const sessions = {};
  for (const collector of COLLECTORS) {
    try {
      const found = collector.detectLiveSession?.() || null;
      if (found) sessions[collector.id] = found;
    } catch {
      /* slot stays empty */
    }
  }
  return sessions;
}

export function collectAllUsage(remaps = {}) {
  const results = [
    ...COLLECTORS.map((collector) => collector.collectUsage()),
    collectClaudeCodeUsage(),
  ];

  const byAgent = {};
  const extras = [];

  for (const r of results) {
    let agentId = r.agentId;
    if (!agentId && remaps[r.source]) agentId = remaps[r.source];
    if (!agentId) {
      extras.push(r);
      continue;
    }
    if (!r.ok) {
      extras.push(r);
      continue;
    }
    byAgent[agentId] = {
      agentId,
      tokensIn: r.tokensIn || 0,
      tokensOut: r.tokensOut || 0,
      model: r.model || null,
      source: r.source,
      meta: r,
    };
  }

  return {
    syncedAt: new Date().toISOString(),
    byAgent,
    extras,
    results,
    sessions: detectLiveSessions(),
    collectors: COLLECTORS.map((collector) => collector.id),
  };
}
