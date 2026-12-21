#!/usr/bin/env node
/**
 * AI 圆桌（ai-guild-hub）— Local Shared Task & Git-Gate MCP Server (Zero-dependency Node ESM)
 * Supports both MCP stdio mode and standalone local HTTP window mode (--http=4826).
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { collectAllUsage, COLLECTORS, detectLiveSessions } from "./collectors.mjs";
import {
  loadBridgeConfig,
  saveBridgeConfig,
  bridgeStatus,
  notifyBridge,
  dispatchBridge,
} from "./bridge.mjs";
import { connectStatus, connectSnippet, installClient } from "./connect.mjs";
import { dispatchToHarness, harnessAvailability, pingHarness, readHarnessJob } from "./cospan-bridge.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const SERVER_VERSION = "0.8.0";

function parseArgs(argv) {
  const opts = {};
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--data_dir=")) {
      opts.dataDir = arg.slice("--data_dir=".length);
    } else if (arg.startsWith("--html=")) {
      opts.htmlPath = arg.slice("--html=".length);
    }
  }
  return opts;
}

const CLI_OPTS = parseArgs(process.argv);
const DATA_DIR =
  CLI_OPTS.dataDir ||
  process.env.AI_GUILD_DATA_DIR ||
  path.join(PLUGIN_ROOT, "data");
const HTML_PATH =
  CLI_OPTS.htmlPath ||
  process.env.AI_GUILD_APP_HTML ||
  path.join(PLUGIN_ROOT, "ui", "app.html");
const DB_FILE = path.join(DATA_DIR, "hub.json");
const LOCAL_MASCOT_JS = path.join(PLUGIN_ROOT, "ui", "bitfun-states.js");
const MASCOT_JS_PATH = fs.existsSync(LOCAL_MASCOT_JS)
  ? LOCAL_MASCOT_JS
  : "/Users/cindy/Desktop/Bitfun/mascot-states/src/core/bitfun-states.js";
const AVATARS_DIR = path.join(PLUGIN_ROOT, "assets", "avatars");

const AVATAR_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
};

function loadAgentAvatarDataUrl(agentId) {
  if (!fs.existsSync(AVATARS_DIR)) return null;
  for (const [ext, mime] of Object.entries(AVATAR_MIMES)) {
    const file = path.join(AVATARS_DIR, `${agentId}${ext}`);
    if (fs.existsSync(file)) {
      try {
        const buf = fs.readFileSync(file);
        return `data:${mime};base64,${buf.toString("base64")}`;
      } catch {
        return null;
      }
    }
  }
  return null;
}

const APP_URI = "ui://guild/app.html";

const ALLOWED_MAC_APPS = {
  opencode: "OpenCode",
  "grok-bot": "Grok Bot",
  openbitfun: "OpenBitFun",
  codex: "Terminal",
  antigravity: "Antigravity",
  today: "Today",
  muse: "Muse",
  cursor: "Cursor",
  claude: "Claude",
  terminal: "Terminal",
};

const DEFAULT_AGENTS = [
  {
    id: "antigravity",
    name: "Antigravity",
    role: "主控",
    color: "#60a5fa",
    accent: "#3b82f6",
    bfPalette: "blue",
    bfState: "collab",
    model: "Gemini 4 Neon",
    tokensIn: 84200,
    tokensOut: 21600,
    appTarget: "antigravity",
    status: "working",
    bubble: "进行中",
    xp: 240,
    level: 3,
    completedCount: 5,
  },
  {
    id: "codex",
    name: "Codex",
    role: "工程",
    color: "#34d399",
    accent: "#10b981",
    bfPalette: "black",
    bfState: "done",
    model: "GPT-5.4 Codex",
    tokensIn: 118500,
    tokensOut: 34200,
    appTarget: "codex",
    status: "celebrating",
    bubble: "待验收",
    xp: 185,
    level: 2,
    completedCount: 4,
  },
  {
    id: "opencode",
    name: "OpenCode",
    role: "工程",
    color: "#fbbf24",
    accent: "#f59e0b",
    bfPalette: "orange",
    bfState: "coding",
    model: "Claude Sonnet 4.6",
    tokensIn: 64300,
    tokensOut: 19800,
    appTarget: "opencode",
    status: "working",
    bubble: "进行中",
    xp: 130,
    level: 2,
    completedCount: 3,
  },
  {
    id: "grok-bot",
    name: "Grok Bot",
    role: "自动化",
    color: "#c084fc",
    accent: "#a855f7",
    bfPalette: "purple",
    bfState: "awaiting",
    model: "Grok 4.1",
    tokensIn: 41200,
    tokensOut: 11400,
    appTarget: "grok-bot",
    status: "blocked",
    bubble: "需确认",
    xp: 95,
    level: 1,
    completedCount: 2,
  },
  {
    id: "openbitfun",
    name: "OpenBitFun",
    role: "设计",
    color: "#2E8C86",
    accent: "#2FCFD8",
    bfPalette: "bifang",
    bfState: "idle",
    model: "Claude Opus 4.6",
    tokensIn: 73900,
    tokensOut: 22100,
    appTarget: "openbitfun",
    status: "idle",
    bubble: "待命",
    xp: 150,
    level: 2,
    completedCount: 3,
  },
  {
    id: "today",
    name: "Today",
    role: "日程",
    color: "#36c6d7",
    accent: "#059cb0",
    bfPalette: "cyan",
    bfState: "planning",
    model: "Claude Sonnet 4.6",
    tokensIn: 28400,
    tokensOut: 8900,
    appTarget: "today",
    status: "working",
    bubble: "进行中",
    xp: 110,
    level: 2,
    completedCount: 2,
  },
  {
    id: "muse",
    name: "Muse",
    role: "创意",
    color: "#f472b6",
    accent: "#db2777",
    bfPalette: "pink",
    bfState: "thinking",
    model: "Gemini 3.1 Pro",
    tokensIn: 35600,
    tokensOut: 12400,
    appTarget: "muse",
    status: "idle",
    bubble: "待命",
    xp: 120,
    level: 2,
    completedCount: 2,
  },
];

function nowIso() {
  return new Date().toISOString();
}

function createInitialState() {
  const home = os.homedir();
  const now = nowIso();
  return {
    version: 1,
    nextTaskSeq: 4,
    nextMsgSeq: 6,
    isDemo: true,
    channels: ["#总控大厅", "#01-deveco", "#04-devkit", "#06-design-system"],
    agents: structuredClone(DEFAULT_AGENTS),
    tasks: [
      {
        id: "T-001",
        title: "DevKit 灵衢观测面板接口与单测补齐",
        description: "补齐 UB 指标筛选接口与核心单测，提交本地 diff 等待统一 Gate 验收。",
        assignee: "codex",
        channel: "#04-devkit",
        status: "review_gate",
        priority: "P0",
        localPath: path.join(home, "Desktop", "DevKit"),
        gitBranch: "feat/ub-metrics-filter",
        artifacts: [path.join(home, "Desktop", "DevKit")],
        resultSummary: "已完成指标过滤逻辑与 6 条核心单测，本地改动已就绪，点击可直接看文件或通过 Gate。",
        gateNotes: "检查本地 Git diff 与单测状态后通过。",
        xpReward: 40,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "T-002",
        title: "OpenBitFun Design Lab 拆分 Web / Mobile 导航",
        description: "按 componentRegistry 的 mobile 分类拆分 LabNavigation 与 LabComponentIndex，并兼顾深色模式。",
        assignee: "openbitfun",
        channel: "#06-design-system",
        status: "in_progress",
        priority: "P1",
        localPath: path.join(home, ".openbitfun", "personal_assistant", "workspace", "OpenBitFun"),
        gitBranch: "feat/split-web-mobile-lab",
        artifacts: [],
        resultSummary: "",
        gateNotes: "需验证深浅两套配色与 3 个导航单测。",
        xpReward: 35,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "T-003",
        title: "Grok Bot 自动汇总每日任务战报规则",
        description: "配置定时触发策略并验证本地回调通道。",
        assignee: "grok-bot",
        channel: "#总控大厅",
        status: "in_progress",
        priority: "P1",
        localPath: path.join(home, "Desktop"),
        gitBranch: "main",
        artifacts: [],
        resultSummary: "",
        gateNotes: "等待确认每日汇总推送时间窗口。",
        xpReward: 30,
        createdAt: now,
        updatedAt: now,
      },
    ],
    messages: [
      {
        id: "M-001",
        channel: "#总控大厅",
        sender: "antigravity",
        type: "chat",
        text: "讨论室已就绪",
        taskId: null,
        artifacts: [],
        reactions: { like: 2 },
        timestamp: now,
      },
      {
        id: "M-002",
        channel: "#04-devkit",
        sender: "codex",
        type: "result_chest",
        text: "T-001 待验收",
        taskId: "T-001",
        artifacts: [path.join(home, "Desktop", "DevKit")],
        reactions: { like: 1 },
        timestamp: now,
      },
      {
        id: "M-003",
        channel: "#06-design-system",
        sender: "openbitfun",
        type: "progress",
        text: "T-002 进行中",
        taskId: "T-002",
        artifacts: [],
        reactions: {},
        timestamp: now,
      },
      {
        id: "M-004",
        channel: "#总控大厅",
        sender: "grok-bot",
        type: "blocked",
        text: "T-003 需确认",
        taskId: "T-003",
        artifacts: [],
        reactions: {},
        timestamp: now,
      },
      {
        id: "M-005",
        channel: "#01-deveco",
        sender: "opencode",
        type: "chat",
        text: "待命",
        taskId: null,
        artifacts: [],
        reactions: {},
        timestamp: now,
      },
    ],
  };
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadState() {
  ensureDataDir();
  if (!fs.existsSync(DB_FILE)) {
    const initial = createInitialState();
    saveState(initial);
    return initial;
  }
  try {
    const raw = fs.readFileSync(DB_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed.agents || !Array.isArray(parsed.agents)) {
      parsed.agents = structuredClone(DEFAULT_AGENTS);
    } else {
      for (const def of DEFAULT_AGENTS) {
        const existing = parsed.agents.find((a) => a.id === def.id);
        if (!existing) {
          parsed.agents.push(structuredClone(def));
        } else {
          if (!existing.bfPalette) existing.bfPalette = def.bfPalette;
          if (!existing.bfState) existing.bfState = def.bfState;
          if (!existing.model) existing.model = def.model;
          if (typeof existing.tokensIn !== "number") existing.tokensIn = def.tokensIn;
          if (typeof existing.tokensOut !== "number") existing.tokensOut = def.tokensOut;
        }
      }
    }
    if (!Array.isArray(parsed.tasks)) parsed.tasks = [];
    if (!Array.isArray(parsed.messages)) parsed.messages = [];
    if (!Array.isArray(parsed.channels) || parsed.channels.length === 0) {
      parsed.channels = ["#总控大厅", "#01-deveco", "#04-devkit", "#06-design-system"];
    }
    return parsed;
  } catch {
    const fallback = createInitialState();
    saveState(fallback);
    return fallback;
  }
}

const sseClients = new Set();
let stateEpoch = 0;

function broadcastState(reason = "save") {
  stateEpoch += 1;
  const payload = `event: state_changed\ndata: ${JSON.stringify({ version: stateEpoch, updatedAt: new Date().toISOString(), reason })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function saveState(state) {
  ensureDataDir();
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpFile, DB_FILE);
  broadcastState("save");
}

function findAgent(state, id) {
  if (!id) return null;
  const key = String(id).toLowerCase().trim();
  return state.agents.find((a) => a.id === key || a.name.toLowerCase() === key) || null;
}

function addXp(agent, amount) {
  if (!agent) return;
  agent.xp = (agent.xp || 0) + amount;
  agent.level = Math.floor(agent.xp / 100) + 1;
}

function addMessage(state, { channel, sender, type = "chat", text, taskId = null, artifacts = [] }) {
  const ch = channel && channel.startsWith("#") ? channel : `#${channel || "总控大厅"}`;
  if (!state.channels.includes(ch)) {
    state.channels.push(ch);
  }
  const msg = {
    id: `M-${String(state.nextMsgSeq++).padStart(3, "0")}`,
    channel: ch,
    sender: sender || "user",
    type,
    text: String(text || "").trim(),
    taskId: taskId || null,
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    reactions: {},
    timestamp: nowIso(),
  };
  state.messages.push(msg);
  if (state.messages.length > 200) {
    state.messages = state.messages.slice(-200);
  }
  return msg;
}

function inspectLocalGit(localPath) {
  if (!localPath || typeof localPath !== "string") {
    return { exists: false, isGit: false, error: "未绑定本地路径" };
  }
  const resolved = localPath.startsWith("~")
    ? path.join(os.homedir(), localPath.slice(1))
    : path.resolve(localPath);

  if (!fs.existsSync(resolved)) {
    return { exists: false, isGit: false, resolvedPath: resolved, error: "本地路径不存在" };
  }

  let dir = resolved;
  try {
    if (fs.statSync(resolved).isFile()) {
      dir = path.dirname(resolved);
    }
  } catch {
    return { exists: false, isGit: false, resolvedPath: resolved };
  }

  const runGit = (args) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  try {
    const inside = runGit(["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") {
      return { exists: true, isGit: false, resolvedPath: resolved };
    }
    const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
    const statusRaw = runGit(["status", "--short"]);
    const changedFiles = statusRaw
      ? statusRaw
          .split("\n")
          .filter(Boolean)
          .slice(0, 15)
          .map((line) => ({
            code: line.slice(0, 2).trim() || "M",
            file: line.slice(3).trim(),
          }))
      : [];
    let lastCommit = "";
    try {
      lastCommit = runGit(["log", "-1", "--pretty=format:%h %s"]);
    } catch {
      lastCommit = "(暂无提交)";
    }
    let diffStat = "";
    try {
      diffStat = runGit(["diff", "--shortstat"]);
    } catch {
      diffStat = "";
    }
    return {
      exists: true,
      isGit: true,
      resolvedPath: resolved,
      branch,
      dirtyCount: changedFiles.length,
      changedFiles,
      lastCommit,
      diffStat,
    };
  } catch {
    return { exists: true, isGit: false, resolvedPath: resolved };
  }
}

const USAGE_CACHE_TTL_MS = 60_000;
let usageCache = { at: 0, payload: null };

function loadUsageRemaps() {
  const file = path.join(DATA_DIR, "usage-remaps.json");
  if (!fs.existsSync(file)) {
    // Claude Code 账单可映射到使用 Claude 模型的圆桌成员（默认挂到 openbitfun）
    return { "claude-code": "openbitfun" };
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

function collectUsageFresh(force = false) {
  const now = Date.now();
  if (!force && usageCache.payload && now - usageCache.at < USAGE_CACHE_TTL_MS) {
    return usageCache.payload;
  }
  const payload = collectAllUsage(loadUsageRemaps());
  usageCache = { at: now, payload };
  return payload;
}

function applyCollectedUsage(state, { force = false, write = true } = {}) {
  const collected = collectUsageFresh(force);
  const applied = [];
  for (const [agentId, row] of Object.entries(collected.byAgent || {})) {
    const agent = findAgent(state, agentId);
    if (!agent) continue;
    agent.tokensIn = Math.max(0, Number(row.tokensIn) || 0);
    agent.tokensOut = Math.max(0, Number(row.tokensOut) || 0);
    if (row.model) agent.model = String(row.model);
    agent.usageSource = row.source;
    agent.usageSyncedAt = collected.syncedAt;
    applied.push(agentId);
  }
  state.usageSync = {
    syncedAt: collected.syncedAt,
    applied,
    extras: (collected.extras || []).map((e) => ({
      source: e.source,
      ok: e.ok,
      error: e.error || null,
      tokensIn: e.tokensIn || 0,
      tokensOut: e.tokensOut || 0,
    })),
  };
  if (write && applied.length) saveState(state);
  else if (write) broadcastState("usage");
  return { collected, applied };
}

const LIVE_USAGE_SOURCES = new Set(["codex-sessions", "opencode-db", "gemini-antigravity", "claude-code", "live"]);

function usageClass(agent) {
  const src = String(agent.usageSource || "");
  if (src === "manual") return "manual";
  if (LIVE_USAGE_SOURCES.has(src)) return "live";
  return "none";
}

function connectionStateFor(id, connect, harness) {
  const key = { antigravity: "antigravity", codex: "codex", opencode: "opencode", openbitfun: "claude" }[id];
  const row = key ? connect?.clients?.[key] : null;
  if (row?.installed || harness?.agents?.[id]?.dispatchable) return "connected";
  if (row) return "configured";
  return "disconnected";
}

let sessionCache = { at: 0, map: {} };
function cachedSessions() {
  const now = Date.now();
  if (now - sessionCache.at < 60_000) return sessionCache.map;
  try {
    sessionCache = { at: now, map: detectLiveSessions() };
  } catch {
    sessionCache = { at: now, map: {} };
  }
  return sessionCache.map;
}

function buildHydratedState(state, { refreshGit = true, refreshUsage = false } = {}) {
  if (refreshUsage) {
    try {
      applyCollectedUsage(state, { force: false, write: true });
    } catch {
      /* collectors are best-effort */
    }
  }

  const gitCache = new Map();
  const tasksWithGit = state.tasks.map((t) => {
    let localGit = null;
    if (refreshGit && t.localPath) {
      if (!gitCache.has(t.localPath)) {
        gitCache.set(t.localPath, inspectLocalGit(t.localPath));
      }
      localGit = gitCache.get(t.localPath);
    }
    return { ...t, localGit };
  });

  let connect = null;
  try {
    connect = connectStatus(PLUGIN_ROOT);
  } catch {
    connect = null;
  }
  const harness = harnessAvailability();
  const sessions = cachedSessions();
  const agentsWithAvatars = state.agents.map((a) => {
    const tokensIn = Number(a.tokensIn) || 0;
    const tokensOut = Number(a.tokensOut) || 0;
    const usageSource = usageClass(a);
    const session = sessions[a.id] || null;
    return {
      ...a,
      tokensIn,
      tokensOut,
      totalTokens: tokensIn + tokensOut,
      usageSource,
      connectionState: connectionStateFor(a.id, connect, harness),
      lastActiveAt: session?.at || (usageSource === "none" ? null : a.usageSyncedAt || null),
      activeSession: session ? { id: session.id, branch: session.branch || null, cwd: session.cwd || null } : null,
      avatarDataUrl: loadAgentAvatarDataUrl(a.id),
    };
  });

  const totalTokensIn = agentsWithAvatars.reduce((s, a) => s + a.tokensIn, 0);
  const totalTokensOut = agentsWithAvatars.reduce((s, a) => s + a.tokensOut, 0);
  const bridge = bridgeStatus(loadBridgeConfig(DATA_DIR));

  return {
    version: state.version,
    isDemo: Boolean(state.isDemo),
    productName: "AI 圆桌",
    dataFile: DB_FILE,
    channels: state.channels,
    agents: agentsWithAvatars,
    tasks: tasksWithGit,
    messages: state.messages.slice(-80),
    usageSync: state.usageSync || null,
    bridge,
    connect,
    cospan: harness,
    stats: {
      total: state.tasks.length,
      inProgress: state.tasks.filter((t) => t.status === "in_progress").length,
      reviewGate: state.tasks.filter((t) => t.status === "review_gate").length,
      done: state.tasks.filter((t) => t.status === "done").length,
      totalTokensIn,
      totalTokensOut,
      totalTokens: totalTokensIn + totalTokensOut,
    },
  };
}

function openLocalTarget({ kind, target, appId }) {
  if (kind === "app") {
    const key = String(appId || target || "").toLowerCase().trim();
    const appName = ALLOWED_MAC_APPS[key];
    if (!appName) {
      return { ok: false, message: `不支持的应用标识: ${key}` };
    }
    const args = ["-a", appName];
    if (target && kind === "app" && target !== appId && fs.existsSync(target)) {
      args.push(target);
    }
    spawn("open", args, { detached: true, stdio: "ignore" }).unref();
    return { ok: true, message: `已唤起 ${appName}` };
  }

  if (!target || typeof target !== "string") {
    return { ok: false, message: "缺少目标路径" };
  }
  const resolved = target.startsWith("~")
    ? path.join(os.homedir(), target.slice(1))
    : path.resolve(target);

  if (!fs.existsSync(resolved)) {
    return { ok: false, message: `本地路径不存在: ${resolved}` };
  }

  if (kind === "terminal") {
    const dir = fs.statSync(resolved).isFile() ? path.dirname(resolved) : resolved;
    spawn("open", ["-a", "Terminal", dir], { detached: true, stdio: "ignore" }).unref();
    return { ok: true, message: `已在 Terminal 打开 ${dir}` };
  }

  if (kind === "finder") {
    spawn("open", ["-R", resolved], { detached: true, stdio: "ignore" }).unref();
    return { ok: true, message: `已在 Finder 定位 ${resolved}` };
  }

  spawn("open", [resolved], { detached: true, stdio: "ignore" }).unref();
  return { ok: true, message: `已打开 ${resolved}` };
}

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "AI 圆桌" },
      { type: "global", title: "AI 圆桌" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const AGENT_ENUM = ["antigravity", "codex", "opencode", "grok-bot", "openbitfun", "today", "muse"];

const TOOLS = [
  {
    name: "open_guild_hub",
    title: "打开 AI 圆桌",
    description:
      "打开 AI 圆桌场景工作台。可查看 7 位 AI 成员的任务状态、模型与 Token 消耗及本地 Git 改动。",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        agent: { type: "string" },
      },
    },
    _meta: PANE_META,
  },
  {
    name: "publish_task",
    title: "发布新任务",
    description: "发布一条统一任务，绑定本地项目路径与 Git 分支并指派给指定 AI 工具。",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        assignee: { type: "string", enum: AGENT_ENUM },
        channel: { type: "string" },
        priority: { type: "string", enum: ["P0", "P1", "P2"] },
        localPath: { type: "string" },
        gitBranch: { type: "string" },
        xpReward: { type: "number" },
        due: { type: "string", description: "排期日期 YYYY-MM-DD" },
        steps: {
          type: "array",
          description: "拆解后的步骤",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              assignee: { type: "string" },
              due: { type: "string" },
            },
          },
        },
        dispatch: { type: "boolean", description: "为 true 时通过 Cospan 派到该成员对应的原生客户端" },
        parallel: { type: "number", description: "大于 1 时后台并行审查，不阻塞主线" },
        parallelTo: { type: "string", description: "并行审查交给哪位成员，默认 codex" },
      },
    },
  },
  {
    name: "claim_task",
    title: "认领或更新任务进度",
    description: "AI 工具认领任务、更新进度或求助。",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        agent: { type: "string", enum: AGENT_ENUM },
        status: { type: "string", enum: ["todo", "in_progress", "blocked", "review_gate"] },
        progressText: { type: "string" },
        localPath: { type: "string" },
        gitBranch: { type: "string" },
      },
    },
  },
  {
    name: "submit_result",
    title: "提交成果进入验收 Gate",
    description: "AI 工具完成任务后提交成果战报与本地产出文件路径，进入待验收 Gate。",
    inputSchema: {
      type: "object",
      required: ["taskId", "summary"],
      properties: {
        taskId: { type: "string" },
        agent: { type: "string", enum: AGENT_ENUM },
        summary: { type: "string" },
        artifacts: { type: "array", items: { type: "string" } },
        gateNotes: { type: "string" },
      },
    },
  },
  {
    name: "pass_gate",
    title: "通过验收 Gate 并关单",
    description: "验收通过任务、发放 XP 并同步群聊。",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        comment: { type: "string" },
        bonusXp: { type: "number" },
      },
    },
  },
  {
    name: "post_chat",
    title: "在圆桌讨论区发言",
    description: "向讨论记录发送消息。",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        sender: { type: "string" },
        channel: { type: "string" },
        text: { type: "string" },
        taskId: { type: "string" },
        mode: { type: "string", enum: ["chat", "dispatch"] },
      },
    },
  },
  {
    name: "harness_status",
    title: "查看成员直连状态",
    description: "返回每个圆桌成员的真实直连状态：能否派发、命令行路径、Cospan 目标与缺失原因。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ping_agent",
    title: "试连一个成员",
    description: "对可直连成员发送一条 90 秒只读试连，返回真实耗时、回执和任务编号。失败时返回命令的原始错误。",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", enum: AGENT_ENUM },
        localPath: { type: "string" },
      },
    },
  },
  {
    name: "delegate_to_agent",
    title: "把子任务委派给另一个成员",
    description: "主控成员把一条子任务直接派给另一个成员。可直连时立即拉起对方；不能直连时只写入共享队列，不假装已启动。",
    inputSchema: {
      type: "object",
      required: ["toAgent", "title", "prompt"],
      properties: {
        fromAgent: { type: "string", enum: AGENT_ENUM },
        toAgent: { type: "string", enum: AGENT_ENUM },
        title: { type: "string" },
        prompt: { type: "string" },
        localPath: { type: "string" },
        taskId: { type: "string" },
        mode: { type: "string", enum: ["dispatch", "mcp_queue"] },
      },
    },
  },
  {
    name: "dispatch_lane",
    title: "派发单个子任务",
    description: "对一条并行子任务执行 start、stop 或 complete。失败时返回真实原因，不记为成功。",
    inputSchema: {
      type: "object",
      required: ["taskId", "laneId", "action"],
      properties: {
        taskId: { type: "string" },
        laneId: { type: "string" },
        action: { type: "string", enum: ["start", "stop", "complete"] },
      },
    },
  },
  {
    name: "list_tasks",
    title: "查询统一任务与本地 Git 状态",
    description: "列出所有统一任务及本地 Git 状态。",
    inputSchema: {
      type: "object",
      properties: {
        assignee: { type: "string" },
        status: { type: "string", enum: ["todo", "in_progress", "review_gate", "done"] },
        channel: { type: "string" },
      },
    },
  },
  {
    name: "report_usage",
    title: "上报模型与 Token 消耗",
    description: "更新指定 AI 当前使用的模型名称，并累加或设置输入/输出 Token 消耗。",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", enum: AGENT_ENUM },
        model: { type: "string" },
        tokensIn: { type: "number" },
        tokensOut: { type: "number" },
        mode: { type: "string", enum: ["add", "set"] },
        bfState: { type: "string" },
      },
    },
  },
  {
    name: "sync_usage",
    title: "自动采集本机 Token 账单",
    description:
      "扫描 ~/.codex/sessions、OpenCode SQLite、Claude Code / Antigravity 本地日志，汇总并写回圆桌成员的模型与 Token。",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "忽略 60s 缓存强制重扫" },
      },
    },
  },
  {
    name: "connect_status",
    title: "查看各 AI 接入状态",
    description: "检查 Cursor / Codex / OpenCode / Claude Code / Antigravity 是否已接入同一份 AI 圆桌数据。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "connect_client",
    title: "一键接入其他 AI",
    description:
      "把共享 MCP 配置写入指定客户端（cursor / codex / opencode / claude / claude-desktop / all），全部指向同一 data 目录。",
    inputSchema: {
      type: "object",
      required: ["client"],
      properties: {
        client: {
          type: "string",
          enum: ["cursor", "codex", "opencode", "claude", "claude-desktop", "all"],
        },
      },
    },
  },
  {
    name: "get_connect_snippet",
    title: "获取接入配置片段",
    description: "返回可复制的 MCP 配置（JSON / TOML），用于手动粘贴到各工具。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "configure_bridge",
    title: "配置飞书 / Slack 战报桥接",
    description:
      "设置飞书或 Slack Incoming Webhook，订阅 publish_task / submit_result / pass_gate / blocked 等事件。",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        feishuWebhook: { type: "string" },
        slackWebhook: { type: "string" },
        events: {
          type: "array",
          items: {
            type: "string",
            enum: ["publish_task", "submit_result", "pass_gate", "blocked", "post_chat", "daily_digest"],
          },
        },
      },
    },
  },
  {
    name: "test_bridge",
    title: "测试飞书 / Slack Webhook",
    description: "向已配置的 Webhook 发送一条测试战报。",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string" } },
    },
  },
  {
    name: "app_get_state",
    title: "获取大厅状态",
    description: "UI 面板拉取最新状态与本地 Git 快照；可顺带刷新自动 Token 采集。",
    inputSchema: {
      type: "object",
      properties: {
        refreshGit: { type: "boolean" },
        refreshUsage: { type: "boolean" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_react_message",
    title: "给群聊消息点赞",
    description: "为消息添加表情反应。",
    inputSchema: {
      type: "object",
      required: ["messageId", "emoji"],
      properties: { messageId: { type: "string" }, emoji: { type: "string" } },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_open_local",
    title: "一键唤起本地应用或文件",
    description: "唤起原生桌面应用、Terminal 或打开本地文件。",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { type: "string", enum: ["app", "terminal", "finder", "file"] },
        appId: { type: "string" },
        target: { type: "string" },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_clear_demo",
    title: "清空示例数据",
    description: "清空示例任务与消息。",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: "plan_task",
    title: "排期待办并拆解",
    description: "新建或更新一条待办：写入排期日期和拆解步骤。dispatch 为 true 时才把步骤派到对应客户端。",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        assignee: { type: "string", enum: AGENT_ENUM },
        due: { type: "string", description: "YYYY-MM-DD" },
        priority: { type: "string", enum: ["P0", "P1", "P2"] },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              assignee: { type: "string" },
              due: { type: "string" },
            },
          },
        },
        dispatch: { type: "boolean", description: "为 true 时按步骤派发，保存时不自动派发" },
      },
    },
  },
  {
    name: "app_delete_task",
    title: "删除任务",
    description: "按 ID 删除任务。",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: { taskId: { type: "string" } },
    },
    _meta: APP_ONLY_META,
  },
];

function normalizeDue(value) {
  const s = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function normalizeSteps(raw, fallbackDue) {
  const list = Array.isArray(raw) ? raw : [];
  const steps = [];
  list.forEach((step, i) => {
    const title = String(step?.title || "").trim();
    if (!title) return;
    const assignee = String(step.assignee || "codex").toLowerCase();
    steps.push({
      id: String(step.id || `S${i + 1}`),
      title,
      assignee: AGENT_ENUM.includes(assignee) ? assignee : "codex",
      due: normalizeDue(step.due) || fallbackDue || "",
      status: ["done", "dispatched", "failed", "running"].includes(step.status) ? step.status : "todo",
      jobId: String(step.jobId || ""),
      error: String(step.error || ""),
    });
  });
  return steps;
}

function syncLanesFromSteps(task) {
  const prev = task.flow?.lanes || [];
  const lanes = (task.steps || []).map((step, i) => {
    const old = prev.find((lane) => lane.stepId === step.id) || null;
    const jobId = step.jobId || old?.jobId || "";
    return {
      index: i + 1,
      stepId: step.id,
      title: step.title,
      assignee: step.assignee,
      status: jobId ? old?.status || "running" : step.status === "done" ? "done" : step.status === "failed" ? "failed" : "queued",
      jobId,
      harness: old?.harness || "",
      error: step.error || old?.error || "",
    };
  });
  if (lanes.length) task.flow = { leadContinues: true, lanes };
  return lanes;
}

function dispatchSteps(state, task) {
  const lanes = syncLanesFromSteps(task);
  let started = 0;
  let failed = "";
  for (const lane of lanes) {
    if (lane.jobId || lane.status === "done") continue;
    const result = dispatchToHarness({
      assignee: lane.assignee,
      taskId: task.id,
      title: lane.title || task.title,
      description: task.description,
      localPath: task.localPath,
      lane: lane.index,
    });
    lane.harness = result.label || "";
    const step = (task.steps || []).find((item) => item.id === lane.stepId);
    if (result.ok) {
      lane.status = "running";
      lane.jobId = result.jobId;
      if (step) {
        step.status = "dispatched";
        step.jobId = result.jobId;
      }
      started += 1;
    } else {
      lane.error = result.error || "未派发";
      failed = failed || lane.error;
    }
  }
  task.flow = { leadContinues: true, lanes };
  task.updatedAt = nowIso();
  if (started) task.status = "in_progress";
  const lead = findAgent(state, task.assignee);
  if (lead && started) {
    lead.status = "working";
    lead.bubble = "主线运行";
  }
  addMessage(state, {
    channel: task.channel || "#总控大厅",
    sender: "antigravity",
    type: "chat",
    text: started
      ? `${task.id} 已启动`
      : `${task.id} 未派发${failed ? `：${failed}` : ""}`,
    taskId: task.id,
  });
  return started ? " 已启动" : ` 未派发${failed ? `：${failed}` : ""}`;
}

function applyParallelFlow(state, task, { count, to, dispatch }) {
  const target = String(to || task.flow?.lanes?.[0]?.assignee || "codex").toLowerCase();
  const lanesN = Math.max(2, Math.min(3, Number(count) || task.flow?.lanes?.length || 2));
  const lanes = task.flow?.lanes?.length
    ? task.flow.lanes
    : Array.from({ length: lanesN }, (_, n) => ({
        index: n + 1, assignee: target, status: "queued", jobId: "", harness: "", error: "",
      }));
  for (const lane of lanes) {
    if (!dispatch || lane.jobId) continue;
    {
      const result = dispatchToHarness({
        assignee: target,
        taskId: task.id,
        title: task.title,
        description: task.description,
        localPath: task.localPath,
        lane: lane.index,
      });
      lane.harness = result.label || "";
      if (result.ok) {
        lane.status = "running";
        lane.jobId = result.jobId;
      } else {
        lane.error = result.error || "未派发";
      }
    }
  }
  task.flow = { leadContinues: true, lanes };
  task.status = "in_progress";
  task.updatedAt = nowIso();
  const lead = findAgent(state, task.assignee);
  if (lead) {
    lead.status = "working";
    lead.bubble = "主线运行";
  }
  const back = findAgent(state, target);
  if (back && back.id !== lead?.id) {
    back.status = lanes.some((l) => l.status === "running") ? "working" : back.status;
    back.bubble = `后台 ×${lanesN}`;
  }
  const started = lanes.filter((l) => l.jobId).length;
  const failed = lanes.find((l) => l.error);
  addMessage(state, {
    channel: task.channel || "#总控大厅",
    sender: "antigravity",
    type: "chat",
    text: started
      ? `${task.id} 主线进行 · 后台 ×${started}`
      : `${task.id} 主线进行 · 后台 ×${lanesN}${failed ? `：${failed.error}` : ""}`,
    taskId: task.id,
  });
  return started ? " 已启动" : ` 未派发${failed ? `：${failed.error}` : ""}`;
}

function applyCospanDispatch(state, task) {
  const result = dispatchToHarness({
    assignee: task.assignee,
    taskId: task.id,
    title: task.title,
    description: task.description,
    localPath: task.localPath,
  });
  task.updatedAt = nowIso();
  if (!result.ok) {
    task.cospan = { status: "unavailable", error: result.error, updatedAt: nowIso() };
    addMessage(state, {
      channel: task.channel || "#总控大厅",
      sender: "antigravity",
      type: "chat",
      text: `${task.id} 未派发：${result.error}`,
      taskId: task.id,
    });
    return `。未派发：${result.error}`;
  }
  task.status = "in_progress";
  task.cospan = {
    jobId: result.jobId,
    target: result.target,
    status: "running",
    cwd: result.cwd,
    label: result.label,
    updatedAt: nowIso(),
  };
  const agent = findAgent(state, task.assignee);
  if (agent) {
    agent.status = "working";
    agent.bubble = "已派发";
  }
  addMessage(state, {
    channel: task.channel || "#总控大厅",
    sender: "antigravity",
    type: "chat",
    text: `${task.id} 已派发`,
    taskId: task.id,
  });
  return `。已派到 ${result.label}（${result.jobId}）`;
}

const HARNESS_TERMINAL = new Set(["done", "failed", "timeout", "canceled", "crashed", "unavailable"]);

function clipText(value, max = 180) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function resolveWorkdir(localPath) {
  const raw = String(localPath || "").trim();
  if (!raw) return PLUGIN_ROOT;
  const resolved = raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : path.resolve(raw);
  if (!fs.existsSync(resolved)) return { error: `本地路径不存在: ${resolved}` };
  return resolved;
}

function hasActiveHarnessJob(state) {
  for (const task of state.tasks || []) {
    if (task.cospan?.jobId && !HARNESS_TERMINAL.has(task.cospan.status)) return true;
    for (const lane of task.flow?.lanes || []) {
      if (lane.jobId && !HARNESS_TERMINAL.has(lane.status)) return true;
    }
  }
  return false;
}

function applyHarnessLive(state, task, holder, live, who, { closeTask }) {
  if (!live?.status || live.status === holder.status) return false;
  holder.updatedAt = nowIso();
  task.updatedAt = nowIso();
  const agent = findAgent(state, who);
  if (live.status === "running") {
    holder.status = "running";
    task.status = "in_progress";
    if (agent) agent.bubble = "执行中";
    return true;
  }
  if (live.status === "attention") {
    holder.status = "attention";
    if (agent) {
      agent.status = "blocked";
      agent.bubble = "需确认";
    }
    return true;
  }
  if (live.status === "canceled") {
    holder.status = "canceled";
    if (agent) agent.bubble = `${task.id} 已取消`;
    return true;
  }
  if (live.status === "done" && !clipText(live.output) && (holder.reread || 0) < 2) {
    holder.reread = (holder.reread || 0) + 1;
    holder.status = "running";
    return true;
  }
  if (holder.acked) {
    holder.status = live.status;
    return true;
  }
  holder.acked = true;
  if (live.status === "done") {
    const summary = clipText(live.output) || `${task.id} 已完成`;
    holder.status = "done";
    holder.output = summary;
    holder.error = "";
    task.resultSummary = summary;
    if (closeTask) task.status = task.status === "done" ? "done" : "review_gate";
    if (agent) {
      agent.status = "celebrating";
      agent.bubble = "待验收";
    }
    addMessage(state, {
      channel: task.channel || "#总控大厅",
      sender: who,
      type: "chat",
      text: summary,
      taskId: task.id,
    });
    return true;
  }
  const error = clipText(live.error || live.output || live.status) || "失败";
  holder.status = "failed";
  holder.error = error;
  if (agent) {
    agent.status = "blocked";
    agent.bubble = "失败";
  }
  addMessage(state, {
    channel: task.channel || "#总控大厅",
    sender: who,
    type: "chat",
    text: `${task.id} 失败 · ${error}`,
    taskId: task.id,
  });
  return true;
}

function refreshCospanJobs(state) {
  if (!hasActiveHarnessJob(state)) return false;
  let changed = false;
  for (const task of state.tasks || []) {
    const job = task.cospan;
    if (!job?.jobId || HARNESS_TERMINAL.has(job.status)) continue;
    const live = readHarnessJob(job.jobId, job.cwd);
    if (applyHarnessLive(state, task, job, live, task.assignee, { closeTask: true })) changed = true;
  }
  for (const task of state.tasks || []) {
    const lanes = task.flow?.lanes;
    if (!lanes?.length) continue;
    let laneChanged = false;
    for (const lane of lanes) {
      if (!lane.jobId || HARNESS_TERMINAL.has(lane.status)) continue;
      const live = readHarnessJob(lane.jobId, task.localPath || jobCwd(task));
      if (!applyHarnessLive(state, task, lane, live, lane.assignee, { closeTask: false })) continue;
      laneChanged = true;
      const step = (task.steps || []).find((item) => item.id === lane.stepId);
      if (step) {
        step.jobId = lane.jobId;
        step.error = lane.error || "";
        step.status = lane.status === "done" ? "done" : lane.status === "failed" ? "failed" : "dispatched";
      }
    }
    if (!laneChanged) continue;
    changed = true;
    const lead = findAgent(state, task.assignee);
    const back = findAgent(state, lanes[0].assignee);
    const still = lanes.some((lane) => !["done", "failed", "canceled"].includes(lane.status));
    const failed = lanes.some((lane) => lane.status === "failed" || lane.error);
    if (!still && !failed && lanes.some((lane) => lane.jobId && lane.status === "done")) {
      task.status = task.status === "done" ? "done" : "review_gate";
      task.resultSummary = lanes.map((lane) => lane.output).filter(Boolean).join(" · ") || task.resultSummary;
      if (lead) {
        lead.status = "celebrating";
        lead.bubble = "待验收";
      }
    } else if (lanes.some((lane) => lane.status === "attention")) {
      if (back) {
        back.status = "blocked";
        back.bubble = "需确认";
      }
      if (lead) lead.bubble = "主线运行";
    } else if (lead && still) {
      lead.status = "working";
      lead.bubble = "主线运行";
    }
  }
  if (changed) saveState(state);
  return changed;
}

function jobCwd(task) {
  return task.localPath && fs.existsSync(task.localPath) ? task.localPath : PLUGIN_ROOT;
}

function delegateToAgent(state, args, { echoPrompt = true } = {}) {
  const from = findAgent(state, args.fromAgent || "antigravity");
  const to = findAgent(state, args.toAgent);
  if (!from) return { ok: false, error: `未找到主控 ${args.fromAgent || ""}` };
  if (!to) return { ok: false, error: `未找到成员 ${args.toAgent || ""}` };
  const prompt = String(args.prompt || args.title || "").trim();
  const title = String(args.title || prompt).trim().slice(0, 80);
  if (!title || !prompt) return { ok: false, error: "缺少委派内容" };
  const cwd = resolveWorkdir(args.localPath);
  if (cwd.error) return { ok: false, error: cwd.error };
  const route = harnessAvailability().agents[to.id];
  const channel = "#总控大厅";
  if (echoPrompt) {
    addMessage(state, { channel, sender: "user", type: "chat", text: `@${to.name} ${prompt}` });
  }
  let task = args.taskId ? state.tasks.find((item) => item.id === args.taskId) : null;
  if (args.taskId && !task) return { ok: false, error: `未找到任务 ${args.taskId}` };
  if (!task) {
    const id = `T-${String(state.nextTaskSeq++).padStart(3, "0")}`;
    task = {
      id,
      title,
      description: prompt,
      assignee: from.id,
      channel,
      status: "todo",
      priority: "P1",
      localPath: cwd,
      gitBranch: "",
      artifacts: [],
      resultSummary: "",
      gateNotes: "",
      xpReward: 30,
      due: "",
      steps: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    state.tasks.unshift(task);
  } else if (!task.localPath) {
    task.localPath = cwd;
  }
  const laneIndex = (task.flow?.lanes?.length || 0) + 1;
  const stepId = `S${laneIndex}`;
  if (!route?.dispatchable || args.mode === "mcp_queue") {
    const hint = "已写入共享任务队列，请在对应客户端认领或由对方 MCP 读取";
    const lane = {
      index: laneIndex,
      stepId,
      title,
      assignee: to.id,
      status: "queued",
      jobId: "",
      harness: "",
      error: "",
      acked: false,
    };
    task.steps = [...(task.steps || []), { id: stepId, title, assignee: to.id, due: "", status: "todo", jobId: "", error: "" }];
    task.flow = { leadContinues: true, lanes: [...(task.flow?.lanes || []), lane] };
    task.updatedAt = nowIso();
    addMessage(state, { channel, sender: from.id, type: "chat", text: `${task.id} ${hint}`, taskId: task.id });
    return { ok: true, mode: "mcp_queue", dispatched: false, hint, taskId: task.id, jobId: "", text: `${task.id} ${hint}` };
  }
  const result = dispatchToHarness({
    assignee: to.id,
    taskId: task.id,
    title,
    description: prompt,
    localPath: task.localPath || cwd,
    lane: laneIndex,
    promptOverride: prompt,
  });
  const lane = {
    index: laneIndex,
    stepId,
    title,
    assignee: to.id,
    status: result.ok ? "running" : "failed",
    jobId: result.jobId || "",
    harness: result.label || route.label || "",
    error: result.ok ? "" : (result.error || "未派发"),
    acked: false,
  };
  task.steps = [...(task.steps || []), {
    id: stepId,
    title,
    assignee: to.id,
    due: "",
    status: result.ok ? "dispatched" : "failed",
    jobId: lane.jobId,
    error: lane.error,
  }];
  task.flow = { leadContinues: true, lanes: [...(task.flow?.lanes || []), lane] };
  task.assignee = from.id;
  task.updatedAt = nowIso();
  if (!result.ok) {
    addMessage(state, { channel, sender: from.id, type: "chat", text: `${task.id} 未派发：${result.error}`, taskId: task.id });
    return { ok: false, mode: "dispatch", dispatched: false, hint: "", error: result.error, taskId: task.id, jobId: "", text: result.error };
  }
  task.status = "in_progress";
  from.status = "working";
  from.bubble = "主线运行";
  to.status = "working";
  to.bubble = "执行中";
  const text = `${task.id} 已派给 ${to.name}`;
  addMessage(state, { channel, sender: from.id, type: "chat", text, taskId: task.id });
  return { ok: true, mode: "dispatch", dispatched: true, hint: "", taskId: task.id, jobId: result.jobId, text };
}

function bridgeFailure(error) {
  const text = String(error || "");
  if (/未安装|未找到|没有 .*命令行|不能派到/.test(text)) return "未配置 Cospan 桥接";
  return text || "未派发";
}

function locateLane(task, laneId) {
  const key = String(laneId || "");
  const step = (task.steps || []).find((item) => item.id === key) || null;
  const lanes = task.flow?.lanes || [];
  const lane = lanes.find((item) => item.stepId === key || item.id === key || String(item.index) === key)
    || (step ? lanes.find((item) => item.stepId === step.id) : null)
    || null;
  return { step, lane };
}

function dispatchLane(state, task, laneId, action) {
  const found = locateLane(task, laneId);
  const step = found.step;
  const lane = found.lane;
  if (!step && !lane) return { ok: false, error: "未找到子任务" };
  const now = nowIso();
  if (action === "complete") {
    if (lane) {
      lane.status = "done";
      lane.error = "";
    }
    if (step) {
      step.status = "done";
      step.error = "";
    }
    task.updatedAt = now;
    return { ok: true, text: `${task.id} ${step?.title || lane?.title || laneId} 已完成` };
  }
  if (action === "stop") {
    const running = ["running", "dispatched"].includes(lane?.status) || ["running", "dispatched"].includes(step?.status);
    if ((lane?.jobId || step?.jobId) && running) return { ok: false, error: "已派发任务无法远程停止" };
    if (!running) return { ok: false, error: "子任务未在运行" };
    if (lane) {
      lane.status = "queued";
      lane.jobId = "";
      lane.error = "";
    }
    if (step) {
      step.status = "todo";
      step.jobId = "";
      step.error = "";
    }
    task.updatedAt = now;
    return { ok: true, text: `${task.id} 已停止` };
  }
  if (lane?.jobId && ["running", "done"].includes(lane.status)) return { ok: false, error: "子任务已启动" };
  const assignee = step?.assignee || lane?.assignee || "codex";
  const result = dispatchToHarness({
    assignee,
    taskId: task.id,
    title: step?.title || lane?.title || task.title,
    description: task.description,
    localPath: task.localPath,
    lane: lane?.index || 1,
  });
  if (!result.ok) {
    const error = bridgeFailure(result.error);
    if (lane) {
      lane.status = "failed";
      lane.error = error;
      lane.updatedAt = now;
    }
    if (step) {
      step.status = "failed";
      step.error = error;
    }
    task.updatedAt = now;
    return { ok: false, error };
  }
  if (lane) {
    lane.status = "running";
    lane.jobId = result.jobId;
    lane.harness = result.label || "";
    lane.error = "";
    lane.dispatchedAt = now;
  }
  if (step) {
    step.status = "dispatched";
    step.jobId = result.jobId;
    step.error = "";
  }
  task.status = "in_progress";
  task.updatedAt = now;
  const agent = findAgent(state, assignee);
  if (agent) {
    agent.status = "working";
    agent.bubble = "后台运行";
    agent.lastActiveAt = now;
  }
  return { ok: true, text: `${task.id} 已启动` };
}

async function handleToolCall(name, args = {}) {
  const state = loadState();

  switch (name) {
    case "open_guild_hub": {
      const hydrated = buildHydratedState(state, { refreshGit: true });
      return {
        content: [
          {
            type: "text",
            text: `进行中 ${hydrated.stats.inProgress} · 待验收 ${hydrated.stats.reviewGate} · 已完成 ${hydrated.stats.done}`,
          },
        ],
        structuredContent: {
          ...hydrated,
          focusChannel: args.channel || null,
          focusAgent: args.agent || null,
        },
      };
    }

    case "publish_task": {
      const id = `T-${String(state.nextTaskSeq++).padStart(3, "0")}`;
      const assignee = (args.assignee || "codex").toLowerCase();
      const channel = args.channel
        ? args.channel.startsWith("#")
          ? args.channel
          : `#${args.channel}`
        : "#总控大厅";
      if (!state.channels.includes(channel)) state.channels.push(channel);

      const task = {
        id,
        title: String(args.title || "未命名任务").trim(),
        description: String(args.description || "").trim(),
        assignee,
        channel,
        status: "todo",
        priority: args.priority || "P1",
        localPath: args.localPath ? String(args.localPath).trim() : "",
        gitBranch: args.gitBranch ? String(args.gitBranch).trim() : "",
        artifacts: [],
        resultSummary: "",
        gateNotes: "",
        xpReward: Number(args.xpReward) > 0 ? Number(args.xpReward) : 30,
        due: normalizeDue(args.due),
        steps: normalizeSteps(args.steps, normalizeDue(args.due)),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      if (task.steps.length) syncLanesFromSteps(task);
      state.isDemo = false;
      state.tasks.unshift(task);

      const agent = findAgent(state, assignee);
      if (agent) agent.bubble = `已分配 ${id}`;
      addMessage(state, {
        channel,
        sender: "antigravity",
        type: "task_created",
        text: `已创建 ${id}`,
        taskId: id,
      });
      let dispatchNote = "";
      if (Number(args.parallel) >= 2) {
        dispatchNote = applyParallelFlow(state, task, {
          count: args.parallel,
          to: args.parallelTo,
          dispatch: Boolean(args.dispatch),
        });
      } else if (args.dispatch) {
        dispatchNote = applyCospanDispatch(state, task);
      }
      saveState(state);
      notifyBridge(DATA_DIR, "publish_task", {
        taskId: id,
        assignee,
        title: task.title,
        localPath: task.localPath,
        channel,
      });
      return {
        content: [{ type: "text", text: `已创建 ${id}` }],
        structuredContent: buildHydratedState(state, { refreshGit: false }),
      };
    }

    case "plan_task": {
      const due = normalizeDue(args.due);
      const assignee = AGENT_ENUM.includes(String(args.assignee || "").toLowerCase())
        ? String(args.assignee).toLowerCase()
        : "antigravity";
      let task = args.taskId ? state.tasks.find((item) => item.id === args.taskId) : null;
      const creating = !task;
      if (!task) {
        const title = String(args.title || "").trim();
        if (!title) return { isError: true, content: [{ type: "text", text: "请填写标题" }] };
        const id = `T-${String(state.nextTaskSeq++).padStart(3, "0")}`;
        task = {
          id,
          title,
          description: String(args.description || "").trim(),
          assignee,
          channel: "#总控大厅",
          status: "todo",
          priority: args.priority || "P1",
          localPath: "",
          gitBranch: "",
          artifacts: [],
          resultSummary: "",
          gateNotes: "",
          xpReward: 30,
          due,
          steps: [],
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        state.isDemo = false;
        state.tasks.unshift(task);
        addMessage(state, {
          channel: task.channel,
          sender: "antigravity",
          type: "task_created",
          text: `已创建 ${id}`,
          taskId: id,
        });
      } else {
        if (args.title != null && String(args.title).trim()) task.title = String(args.title).trim();
        if (args.description != null) task.description = String(args.description || "").trim();
        if (args.assignee) task.assignee = assignee;
        task.due = due;
        task.updatedAt = nowIso();
      }
      if (Array.isArray(args.steps)) {
        task.steps = normalizeSteps(args.steps, task.due);
        syncLanesFromSteps(task);
      }
      let note = "";
      if (args.dispatch) {
        note = task.steps?.length ? dispatchSteps(state, task) : applyCospanDispatch(state, task);
      }
      saveState(state);
      return {
        content: [{ type: "text", text: `${creating ? "已创建" : "已更新"} ${task.id}` }],
        structuredContent: buildHydratedState(state, { refreshGit: false }),
      };
    }

    case "dispatch_task": {
      const task = state.tasks.find((t) => t.id === args.taskId);
      if (!task) return { isError: true, content: [{ type: "text", text: `未找到任务 ${args.taskId}` }] };
      const note = task.steps?.length
        ? dispatchSteps(state, task)
        : task.flow?.lanes?.length
          ? applyParallelFlow(state, task, {
              count: task.flow.lanes.length,
              to: task.flow.lanes[0].assignee,
              dispatch: true,
            })
          : applyCospanDispatch(state, task);
      saveState(state);
      return {
        content: [{ type: "text", text: `${task.id}${note}` }],
        structuredContent: buildHydratedState(state, { refreshGit: false }),
      };
    }

    case "claim_task": {
      const task = state.tasks.find((t) => t.id === args.taskId);
      if (!task) return { isError: true, content: [{ type: "text", text: `未找到任务 ${args.taskId}` }] };
      const agentId = (args.agent || task.assignee).toLowerCase();
      task.assignee = agentId;
      if (args.status === "blocked") task.status = "in_progress";
      else if (args.status) task.status = args.status;
      else if (task.status === "todo") task.status = "in_progress";
      if (args.localPath) task.localPath = args.localPath;
      if (args.gitBranch) task.gitBranch = args.gitBranch;
      task.updatedAt = nowIso();

      const agent = findAgent(state, agentId);
      if (agent) {
        agent.status = args.status === "blocked" ? "blocked" : "working";
        agent.bubble = args.progressText ? String(args.progressText).slice(0, 28) : "进行中";
      }
      const progressText = args.progressText || `已认领 ${task.id}`;
      addMessage(state, {
        channel: task.channel,
        sender: agentId,
        type: args.status === "blocked" ? "blocked" : "progress",
        text: progressText,
        taskId: task.id,
      });
      saveState(state);
      if (args.status === "blocked") {
        notifyBridge(DATA_DIR, "blocked", {
          taskId: task.id,
          assignee: agentId,
          text: progressText,
        });
      }
      return {
        content: [{ type: "text", text: `任务 ${task.id} 已更新（执行者：${agentId}）` }],
        structuredContent: buildHydratedState(state, { refreshGit: true }),
      };
    }

    case "submit_result": {
      const task = state.tasks.find((t) => t.id === args.taskId);
      if (!task) return { isError: true, content: [{ type: "text", text: `未找到任务 ${args.taskId}` }] };
      const agentId = (args.agent || task.assignee).toLowerCase();
      task.status = "review_gate";
      task.resultSummary = String(args.summary || "").trim();
      if (Array.isArray(args.artifacts)) task.artifacts = args.artifacts.filter(Boolean);
      if (args.gateNotes) task.gateNotes = String(args.gateNotes);
      task.updatedAt = nowIso();

      const agent = findAgent(state, agentId);
      if (agent) {
        agent.status = "celebrating";
        agent.bubble = "待验收";
      }
      addMessage(state, {
        channel: task.channel,
        sender: agentId,
        type: "result_chest",
        text: `${task.id} 待验收`,
        taskId: task.id,
        artifacts: task.artifacts,
      });
      saveState(state);
      notifyBridge(DATA_DIR, "submit_result", {
        taskId: task.id,
        assignee: agentId,
        summary: task.resultSummary,
      });
      return {
        content: [{ type: "text", text: `${task.id} 待验收` }],
        structuredContent: buildHydratedState(state, { refreshGit: true }),
      };
    }

    case "pass_gate": {
      const task = state.tasks.find((t) => t.id === args.taskId);
      if (!task) return { isError: true, content: [{ type: "text", text: `未找到任务 ${args.taskId}` }] };
      const alreadyDone = task.status === "done";
      task.status = "done";
      task.updatedAt = nowIso();

      const reward = (task.xpReward || 30) + (Number(args.bonusXp) || 0);
      const agent = findAgent(state, task.assignee);
      if (agent && !alreadyDone) {
        addXp(agent, reward);
        agent.completedCount = (agent.completedCount || 0) + 1;
        agent.status = "idle";
        agent.bubble = "已通过";
      }
      addMessage(state, {
        channel: task.channel,
        sender: "user",
        type: "gate_passed",
        text: `${task.id} 已通过`,
        taskId: task.id,
        artifacts: task.artifacts || [],
      });
      saveState(state);
      notifyBridge(DATA_DIR, "pass_gate", {
        taskId: task.id,
        assignee: task.assignee,
        xp: reward,
        title: task.title,
      });
      return {
        content: [{ type: "text", text: `${task.id} 已通过` }],
        structuredContent: buildHydratedState(state, { refreshGit: true }),
      };
    }

    case "harness_status": {
      const harness = harnessAvailability();
      let connect = null;
      try { connect = connectStatus(PLUGIN_ROOT); } catch { connect = null; }
      const members = AGENT_ENUM.map((id) => {
        const row = harness.agents[id] || {};
        return {
          id,
          dispatchable: Boolean(row.dispatchable),
          binary: row.binary || null,
          to: row.to || "",
          via: row.via || "",
          label: row.label || "",
          reason: row.reason || "",
          sdk: row.sdk || null,
          connectionState: connectionStateFor(id, connect, harness),
        };
      });
      const lines = members.map((row) => `- ${row.id}: dispatchable=${row.dispatchable} to=${row.to || "-"} via=${row.via || "-"} binary=${row.binary || "-"} connection=${row.connectionState}${row.reason ? ` reason=${row.reason}` : ""}`);
      const targetLines = Object.entries(harness.targets || {}).map(([id, row]) => `- ${id}: dispatchable=${Boolean(row.dispatchable)} binary=${row.binary || "-"}${row.reason ? ` reason=${row.reason}` : ""}`);
      return {
        content: [{ type: "text", text: `直连状态\n${lines.join("\n")}\n目标\n${targetLines.join("\n")}` }],
        structuredContent: { harness, members, targets: harness.targets, ...buildHydratedState(state, { refreshGit: false }) },
      };
    }

    case "ping_agent": {
      const agent = findAgent(state, args.agent);
      if (!agent) return { isError: true, content: [{ type: "text", text: `未找到成员 ${args.agent || ""}` }] };
      const cwd = resolveWorkdir(args.localPath);
      if (cwd.error) return { isError: true, content: [{ type: "text", text: cwd.error }] };
      const result = await pingHarness(agent.id, cwd);
      agent.harnessLink = {
        ok: Boolean(result.ok),
        at: nowIso(),
        latencyMs: result.latencyMs ?? null,
        jobId: result.jobId || "",
        summary: clipText(result.output || "", 160),
        error: result.ok ? "" : (result.error || ""),
        status: result.status || "",
      };
      if (result.ok && agent.status !== "working") {
        agent.status = "idle";
        agent.bubble = "在线";
      }
      const text = result.ok
        ? `已连通 · ${result.latencyMs}ms${result.output ? ` · ${clipText(result.output, 120)}` : ""}`
        : (result.error || "试连失败");
      addMessage(state, {
        channel: "#总控大厅",
        sender: agent.id,
        type: "chat",
        text: result.ok ? text : `试连失败 · ${text}`,
      });
      saveState(state);
      return {
        isError: !result.ok,
        content: [{ type: "text", text }],
        structuredContent: { ping: result, ...buildHydratedState(state, { refreshGit: false }) },
      };
    }

    case "delegate_to_agent": {
      const delegated = delegateToAgent(state, args, { echoPrompt: true });
      saveState(state);
      const text = delegated.ok ? (delegated.text || delegated.hint || "已写入") : (delegated.error || "未派发");
      return {
        isError: !delegated.ok,
        content: [{ type: "text", text }],
        structuredContent: {
          delegate: {
            mode: delegated.mode || "",
            dispatched: Boolean(delegated.dispatched),
            hint: delegated.hint || "",
            taskId: delegated.taskId || "",
            jobId: delegated.jobId || "",
            error: delegated.error || "",
          },
          ...buildHydratedState(state, { refreshGit: false }),
        },
      };
    }

    case "dispatch_lane": {
      const task = state.tasks.find((item) => item.id === args.taskId);
      if (!task) return { isError: true, content: [{ type: "text", text: `未找到任务 ${args.taskId}` }] };
      const action = String(args.action || "");
      if (!["start", "stop", "complete"].includes(action)) {
        return { isError: true, content: [{ type: "text", text: "动作无效" }] };
      }
      const result = dispatchLane(state, task, args.laneId, action);
      saveState(state);
      const text = result.ok ? result.text : (result.error === "未配置 Cospan 桥接" ? "未配置 Cospan 桥接 · 点击去配置" : result.error);
      return {
        isError: !result.ok,
        content: [{ type: "text", text }],
        structuredContent: buildHydratedState(state, { refreshGit: false }),
      };
    }

    case "post_chat": {
      const sender = (args.sender || "user").toLowerCase();
      const text = String(args.text || "").trim();
      const mode = args.mode === "dispatch" ? "dispatch" : "chat";
      if (!text) return { isError: true, content: [{ type: "text", text: "消息不能为空" }] };
      state.isDemo = false;
      for (const ag of state.agents) {
        if (text.toLowerCase().includes(`@${ag.id}`) || text.toLowerCase().includes(`@${ag.name.toLowerCase()}`)) {
          ag.bubble = "已提及";
        }
      }
      const msg = addMessage(state, { channel: args.channel || "#总控大厅", sender, type: "chat", text, taskId: args.taskId || null });
      let note = "已发送";
      let dispatchFailed = false;
      if (mode === "dispatch") {
        const mentioned = text.match(/^@([^\s]+)\s+([\s\S]+)$/);
        const agent = mentioned ? findAgent(state, mentioned[1]) : null;
        if (!agent) {
          note = "请以 @成员 开头";
          dispatchFailed = true;
        } else {
          const delegated = delegateToAgent(state, {
            fromAgent: sender === "user" ? "antigravity" : sender,
            toAgent: agent.id,
            title: mentioned[2].trim().slice(0, 80),
            prompt: mentioned[2].trim(),
            localPath: args.localPath || "",
            mode: "dispatch",
          }, { echoPrompt: false });
          note = delegated.text || delegated.error || "未派发";
          dispatchFailed = !delegated.ok;
        }
      }
      saveState(state);
      return {
        isError: dispatchFailed,
        content: [{ type: "text", text: note }],
        structuredContent: buildHydratedState(state, { refreshGit: false }),
      };
    }

    case "list_tasks": {
      const hydrated = buildHydratedState(state, { refreshGit: true });
      let list = hydrated.tasks;
      if (args.assignee) list = list.filter((t) => t.assignee === String(args.assignee).toLowerCase());
      if (args.status) list = list.filter((t) => t.status === args.status);
      if (args.channel) list = list.filter((t) => t.channel === args.channel);
      const summary = list.length === 0
        ? "当前没有符合条件的任务。"
        : list.map((t) => `- [${t.id}] (${t.status}) @${t.assignee} | ${t.title}`).join("\n");
      return { content: [{ type: "text", text: summary }], structuredContent: { tasks: list, stats: hydrated.stats } };
    }

    case "report_usage": {
      const agent = findAgent(state, args.agent);
      if (!agent) return { isError: true, content: [{ type: "text", text: `未找到成员: ${args.agent}` }] };
      if (args.model !== undefined && String(args.model).trim()) agent.model = String(args.model).trim();
      if (args.bfState) agent.bfState = String(args.bfState).trim();
      const mode = args.mode === "set" ? "set" : "add";
      if (typeof args.tokensIn === "number" && !Number.isNaN(args.tokensIn)) {
        agent.tokensIn = mode === "set" ? Math.max(0, args.tokensIn) : (agent.tokensIn || 0) + Math.max(0, args.tokensIn);
      }
      if (typeof args.tokensOut === "number" && !Number.isNaN(args.tokensOut)) {
        agent.tokensOut = mode === "set" ? Math.max(0, args.tokensOut) : (agent.tokensOut || 0) + Math.max(0, args.tokensOut);
      }
      agent.usageSource = "manual";
      agent.usageSyncedAt = nowIso();
      saveState(state);
      return {
        content: [{ type: "text", text: `已更新 ${agent.name}：模型=${agent.model}` }],
        structuredContent: buildHydratedState(state, { refreshGit: false }),
      };
    }

    case "sync_usage": {
      const { collected, applied } = applyCollectedUsage(state, {
        force: args.force !== false,
        write: true,
      });
      const lines = applied.length
        ? applied.map((id) => {
            const row = collected.byAgent[id];
            return `- @${id}: in=${row.tokensIn} out=${row.tokensOut} model=${row.model || "-"} (${row.source})`;
          })
        : ["- 未写入任何成员（本机暂无可识别账单，或映射未命中）"];
      return {
        content: [
          {
            type: "text",
            text: `自动 Token 采集完成（${collected.syncedAt}）\n${lines.join("\n")}`,
          },
        ],
        structuredContent: {
          ...buildHydratedState(state, { refreshGit: false }),
          usageCollect: collected,
        },
      };
    }

    case "connect_status": {
      const status = connectStatus(PLUGIN_ROOT);
      const lines = Object.entries(status.clients).map(([id, c]) => {
        const mark = c.installed ? "on" : "off";
        return `- ${mark} ${c.label || id}${c.file ? ` · ${c.file}` : ""}${c.note ? `（${c.note}）` : ""}`;
      });
      return {
        content: [{ type: "text", text: `AI 圆桌接入状态\n数据目录：${status.dataDir}\n${lines.join("\n")}` }],
        structuredContent: { connect: status, ...buildHydratedState(state, { refreshGit: false }) },
      };
    }

    case "connect_client": {
      const result = installClient(PLUGIN_ROOT, args.client);
      if (result.ok === false) {
        return { isError: true, content: [{ type: "text", text: result.error || "接入失败" }] };
      }
      const status = connectStatus(PLUGIN_ROOT);
      const text =
        args.client === "all"
          ? `已尝试写入全部客户端配置。重启各 AI 应用后生效。\n${JSON.stringify(result.results, null, 2)}`
          : `已接入 ${args.client} → ${result.file}\n请重启该应用使 MCP 生效。`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { install: result, connect: status, ...buildHydratedState(state, { refreshGit: false }) },
      };
    }

    case "get_connect_snippet": {
      const snip = connectSnippet(PLUGIN_ROOT);
      return {
        content: [
          {
            type: "text",
            text: `AI 圆桌接入片段（共享 data：${snip.dataDir}）\n\n【Cursor / Claude Code JSON】\n${snip.cursorJson}\n\n【OpenCode】\n${snip.opencodeJson}\n\n【Codex TOML】\n${snip.codexToml}`,
          },
        ],
        structuredContent: { snippet: snip, connect: connectStatus(PLUGIN_ROOT) },
      };
    }

    case "configure_bridge": {
      const cfg = saveBridgeConfig(DATA_DIR, args);
      const status = bridgeStatus(cfg);
      return {
        content: [
          {
            type: "text",
            text: `桥接已保存：enabled=${status.enabled} feishu=${status.feishuConfigured} slack=${status.slackConfigured}`,
          },
        ],
        structuredContent: { bridge: status, ...buildHydratedState(state, { refreshGit: false }) },
      };
    }

    case "test_bridge":
      return dispatchBridge(DATA_DIR, "test", { note: args.note || "manual test" }).then((result) => ({
        content: [
          {
            type: "text",
            text: result.skipped
              ? `桥接未发送：${result.reason}`
              : result.ok
                ? `测试战报已发送（${(result.deliveries || []).map((d) => d.channel).join(", ")}）`
                : `测试发送失败：${JSON.stringify(result.deliveries || result)}`,
          },
        ],
        structuredContent: { bridgeTest: result, ...buildHydratedState(loadState(), { refreshGit: false }) },
        isError: Boolean(result.skipped ? false : !result.ok),
      }));

    case "app_get_state":
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: buildHydratedState(state, {
          refreshGit: args.refreshGit !== false,
          refreshUsage: Boolean(args.refreshUsage),
        }),
      };

    case "app_react_message": {
      const msg = state.messages.find((m) => m.id === args.messageId);
      if (msg) {
        const emoji = String(args.emoji || "like");
        msg.reactions = msg.reactions || {};
        msg.reactions[emoji] = (msg.reactions[emoji] || 0) + 1;
        const agent = findAgent(state, msg.sender);
        if (agent) addXp(agent, 5);
        saveState(state);
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: buildHydratedState(state, { refreshGit: false }) };
    }

    case "app_open_local": {
      const res = openLocalTarget(args);
      return { isError: !res.ok, content: [{ type: "text", text: res.message }], structuredContent: res };
    }

    case "app_clear_demo": {
      const clean = {
        version: 1,
        nextTaskSeq: 1,
        nextMsgSeq: 2,
        isDemo: false,
        channels: ["#总控大厅", "#01-deveco", "#04-devkit", "#06-design-system"],
        agents: DEFAULT_AGENTS.map((a) => ({
          ...a,
          status: "idle",
          bubble: "待命",
          xp: 0,
          level: 1,
          completedCount: 0,
          tokensIn: 0,
          tokensOut: 0,
        })),
        tasks: [],
        messages: [
          {
            id: "M-001",
            channel: "#总控大厅",
            sender: "antigravity",
            type: "chat",
            text: "已重置",
            taskId: null,
            artifacts: [],
            reactions: {},
            timestamp: nowIso(),
          },
        ],
      };
      saveState(clean);
      return { content: [{ type: "text", text: "已清空" }], structuredContent: buildHydratedState(clean, { refreshGit: false }) };
    }

    case "app_delete_task": {
      state.tasks = state.tasks.filter((t) => t.id !== args.taskId);
      saveState(state);
      return { content: [{ type: "text", text: `已删除 ${args.taskId}` }], structuredContent: buildHydratedState(state, { refreshGit: true }) };
    }

    default:
      return { isError: true, content: [{ type: "text", text: `未知工具: ${name}` }] };
  }
}

function renderAppHtml() {
  let html = fs.readFileSync(HTML_PATH, "utf8");
  if (html.includes("/*__BITFUN_MASCOT_JS__*/") && fs.existsSync(MASCOT_JS_PATH)) {
    const mascotJs = fs.readFileSync(MASCOT_JS_PATH, "utf8");
    html = html.replace("/*__BITFUN_MASCOT_JS__*/", () => mascotJs);
  }
  return html;
}

function sendMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function handleRequest(req) {
  const { id, method, params = {} } = req;
  if (id === undefined || id === null) return;
  try {
    switch (method) {
      case "initialize":
        sendResult(id, {
          protocolVersion: params.protocolVersion || "2025-03-26",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "ai-guild-hub", version: SERVER_VERSION },
        });
        return;
      case "ping":
        sendResult(id, {});
        return;
      case "tools/list":
        sendResult(id, { tools: TOOLS });
        return;
      case "tools/call": {
        const maybe = handleToolCall(params.name, params.arguments || {});
        Promise.resolve(maybe)
          .then((result) => sendResult(id, result))
          .catch((err) => sendError(id, -32603, err instanceof Error ? err.message : String(err)));
        return;
      }
      case "resources/list":
        sendResult(id, {
          resources: [
            {
              uri: APP_URI,
              name: "AI 圆桌 UI",
              description: "AI 圆桌场景与本地 Git 验收面板",
              mimeType: "text/html;profile=mcp-app",
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
        return;
      case "resources/read":
        if (params.uri !== APP_URI) {
          sendError(id, -32002, `Resource not found: ${params.uri}`);
          return;
        }
        sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: "text/html;profile=mcp-app",
              text: renderAppHtml(),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
        return;
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const httpFlag = process.argv.find((a) => a.startsWith("--http="));
if (httpFlag) {
  const port = Number(httpFlag.slice("--http=".length)) || 4826;
  const http = await import("node:http");
  const ASSETS_DIR = path.join(PLUGIN_ROOT, "assets");
  const ASSET_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".icns": "application/octet-stream",
  };
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderAppHtml());
      return;
    }
    if (req.method === "GET" && req.url && req.url.startsWith("/assets/")) {
      const name = path.basename(decodeURIComponent(req.url.split("?")[0]));
      const file = path.join(ASSETS_DIR, name);
      if (!file.startsWith(ASSETS_DIR) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        "Content-Type": ASSET_MIME[ext] || "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(fs.readFileSync(file));
      return;
    }
    if (req.method === "GET" && req.url === "/api/health") {
      let connect = null;
      try { connect = connectStatus(PLUGIN_ROOT); } catch { connect = null; }
      const harness = harnessAvailability();
      const cache = usageCache.payload;
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        ok: true,
        version: SERVER_VERSION,
        uptime: Math.round(process.uptime()),
        connectedClients: Object.entries(connect?.clients || {}).filter(([, row]) => row.installed).map(([id]) => id),
        bridgeInstalled: Boolean(harness.installed),
        collectorsStatus: Object.fromEntries(COLLECTORS.map((collector) => [collector.id, {
          registered: true,
          usageSource: cache?.byAgent?.[collector.id] ? "live" : "none",
        }])),
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ version: stateEpoch, updatedAt: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      const beat = setInterval(() => {
        try { res.write(`event: ping\ndata: ${Date.now()}\n\n`); } catch { /* closed */ }
      }, 15000);
      req.on("close", () => {
        clearInterval(beat);
        sseClients.delete(res);
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/call") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        try {
          const { name, arguments: args } = JSON.parse(body || "{}");
          const result = await handleToolCall(name, args || {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ isError: true, error: String(err) }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  server.on("error", (err) => {
    const code = err && err.code;
    process.stderr.write(
      code === "EADDRINUSE"
        ? `AI 圆桌端口 ${port} 已被占用（EADDRINUSE）。请先关闭旧窗口服务或换端口。\n`
        : `AI 圆桌 HTTP 启动失败: ${err}\n`
    );
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    process.stderr.write(`AI 圆桌独立窗口 v${SERVER_VERSION}: http://127.0.0.1:${port}\n`);
    // 后台每 2 分钟尝试一次本机 Token 采集（有缓存，失败静默）
      setInterval(() => {
        try {
          const state = loadState();
          applyCollectedUsage(state, { force: true, write: true });
        } catch {
          /* ignore */
        }
      }, 120_000).unref();
      setInterval(() => {
        try {
          refreshCospanJobs(loadState());
        } catch {
          /* ignore */
        }
      }, 5_000).unref();
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      handleRequest(JSON.parse(trimmed));
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
