/**
 * One-click MCP connect helpers for AI 圆桌.
 * Writes/merges local client configs so all tools share the same data_dir.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HOME = os.homedir();
const SERVER_KEY = "ai-roundtable";
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveNodeBin() {
  const candidates = ["/usr/local/bin/node", "/opt/homebrew/bin/node", "/usr/bin/node"];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return "node";
}

const NODE_BIN = resolveNodeBin();

export function sharedPaths(pluginRoot) {
  const root = pluginRoot || path.resolve(MODULE_DIR, "..");
  const server = path.join(root, "bin", "server.mjs");
  const dataDir = path.join(root, "data");
  return { root, server, dataDir, nodeBin: NODE_BIN };
}

function ensureParent(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function readJson(file, fallback = {}) {
  if (!fs.existsSync(file)) return structuredClone(fallback);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return structuredClone(fallback);
  }
}

function writeJson(file, obj) {
  ensureParent(file);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function stdArgs(server, dataDir) {
  return [server, `--data_dir=${dataDir}`];
}

function cursorEntry(server, dataDir) {
  return {
    command: NODE_BIN,
    args: stdArgs(server, dataDir),
  };
}

function hasCursor(server, dataDir) {
  const file = path.join(HOME, ".cursor", "mcp.json");
  if (!fs.existsSync(file)) return { installed: false, file };
  const cfg = readJson(file);
  const entry = cfg.mcpServers?.[SERVER_KEY] || cfg.mcpServers?.["ai-guild-hub"];
  const ok = Boolean(entry?.args?.some((a) => String(a).includes(dataDir) || String(a).includes("ai-guild-hub")));
  return { installed: ok, file, key: entry ? SERVER_KEY : null };
}

function installCursor(server, dataDir) {
  const file = path.join(HOME, ".cursor", "mcp.json");
  const cfg = readJson(file, { mcpServers: {} });
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
  delete cfg.mcpServers["ai-guild-hub"];
  cfg.mcpServers[SERVER_KEY] = cursorEntry(server, dataDir);
  writeJson(file, cfg);
  return { ok: true, file, client: "cursor" };
}

function hasClaude(server, dataDir) {
  const file = path.join(HOME, ".claude.json");
  if (!fs.existsSync(file)) return { installed: false, file };
  const cfg = readJson(file);
  const entry = cfg.mcpServers?.[SERVER_KEY] || cfg.mcpServers?.["ai-guild-hub"];
  return {
    installed: Boolean(entry),
    file,
  };
}

function installClaude(server, dataDir) {
  const file = path.join(HOME, ".claude.json");
  const cfg = readJson(file, {});
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
  delete cfg.mcpServers["ai-guild-hub"];
  cfg.mcpServers[SERVER_KEY] = cursorEntry(server, dataDir);
  writeJson(file, cfg);
  return { ok: true, file, client: "claude" };
}

function hasOpenCode(dataDir) {
  const file = path.join(HOME, ".config", "opencode", "opencode.json");
  if (!fs.existsSync(file)) return { installed: false, file };
  const cfg = readJson(file);
  const servers = cfg.mcp?.servers || cfg.mcp || {};
  const entry = servers[SERVER_KEY] || servers["ai-guild-hub"];
  return { installed: Boolean(entry), file };
}

function installOpenCode(server, dataDir) {
  const file = path.join(HOME, ".config", "opencode", "opencode.json");
  const cfg = readJson(file, { $schema: "https://opencode.ai/config.json" });
  if (!cfg.mcp || typeof cfg.mcp !== "object") cfg.mcp = {};
  // Prefer V2 shape; also clean legacy flat key
  if (!cfg.mcp.servers || typeof cfg.mcp.servers !== "object") {
    // migrate flat local servers if present
    const flat = { ...cfg.mcp };
    delete flat.servers;
    delete flat.timeout;
    cfg.mcp = { servers: Object.keys(flat).length ? flat : {} };
  }
  delete cfg.mcp.servers["ai-guild-hub"];
  cfg.mcp.servers[SERVER_KEY] = {
    type: "local",
    command: [NODE_BIN, ...stdArgs(server, dataDir)],
  };
  writeJson(file, cfg);
  return { ok: true, file, client: "opencode" };
}

function hasCodex(dataDir) {
  const file = path.join(HOME, ".codex", "config.toml");
  if (!fs.existsSync(file)) return { installed: false, file };
  const text = fs.readFileSync(file, "utf8");
  const installed =
    text.includes(`[mcp_servers.${SERVER_KEY}]`) ||
    text.includes("[mcp_servers.ai-guild-hub]") ||
    (text.includes("ai-guild-hub/bin/server.mjs") && text.includes("mcp_servers"));
  return { installed, file };
}

function tomlEscape(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function installCodex(server, dataDir) {
  const file = path.join(HOME, ".codex", "config.toml");
  ensureParent(file);
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";

  // Remove old guild block if any
  text = text.replace(/\n?\[mcp_servers\.ai-guild-hub\][\s\S]*?(?=\n\[|\s*$)/g, "\n");
  text = text.replace(/\n?\[mcp_servers\.ai-roundtable\][\s\S]*?(?=\n\[|\s*$)/g, "\n");

  const block = `
[mcp_servers.${SERVER_KEY}]
command = ${tomlEscape(NODE_BIN)}
args = [${tomlEscape(server)}, ${tomlEscape(`--data_dir=${dataDir}`)}]
`;
  text = `${text.trimEnd()}\n${block}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
  return { ok: true, file, client: "codex" };
}

function claudeDesktopFile() {
  return path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json");
}

function hasClaudeDesktop(server, dataDir) {
  const file = claudeDesktopFile();
  if (!fs.existsSync(file)) return { installed: false, file };
  const cfg = readJson(file);
  const entry = cfg.mcpServers?.[SERVER_KEY] || cfg.mcpServers?.["ai-guild-hub"];
  return { installed: Boolean(entry), file };
}

function installClaudeDesktop(server, dataDir) {
  const file = claudeDesktopFile();
  const cfg = readJson(file, {});
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
  delete cfg.mcpServers["ai-guild-hub"];
  cfg.mcpServers[SERVER_KEY] = cursorEntry(server, dataDir);
  writeJson(file, cfg);
  return { ok: true, file, client: "claude-desktop" };
}

function hasAntigravity(pluginRoot) {
  const pluginJson = path.join(pluginRoot, "plugin.json");
  const mcp = path.join(pluginRoot, "mcp_config.json");
  return {
    installed: fs.existsSync(pluginJson) && fs.existsSync(mcp),
    file: pluginRoot,
    note: "Antigravity 插件目录即可用，无需再配",
  };
}

export function connectSnippet(pluginRoot) {
  const { server, dataDir } = sharedPaths(pluginRoot);
  const json = {
    mcpServers: {
      [SERVER_KEY]: {
        command: NODE_BIN,
        args: stdArgs(server, dataDir),
      },
    },
  };
  const opencode = {
    mcp: {
      servers: {
        [SERVER_KEY]: {
          type: "local",
          command: [NODE_BIN, ...stdArgs(server, dataDir)],
        },
      },
    },
  };
  const toml = `[mcp_servers.${SERVER_KEY}]
command = "${NODE_BIN}"
args = ["${server}", "--data_dir=${dataDir}"]
`;
  return {
    serverKey: SERVER_KEY,
    server,
    dataDir,
    nodeBin: NODE_BIN,
    cursorJson: JSON.stringify(json, null, 2),
    claudeJson: JSON.stringify(json, null, 2),
    opencodeJson: JSON.stringify(opencode, null, 2),
    codexToml: toml,
  };
}

export function connectStatus(pluginRoot) {
  const { server, dataDir, root } = sharedPaths(pluginRoot);
  return {
    product: "AI 圆桌",
    serverKey: SERVER_KEY,
    dataDir,
    clients: {
      antigravity: { ...hasAntigravity(root), label: "Antigravity" },
      cursor: { ...hasCursor(server, dataDir), label: "Cursor" },
      codex: { ...hasCodex(dataDir), label: "Codex" },
      opencode: { ...hasOpenCode(dataDir), label: "OpenCode" },
      claude: { ...hasClaude(server, dataDir), label: "Claude Code" },
      "claude-desktop": { ...hasClaudeDesktop(server, dataDir), label: "Claude Desktop" },
    },
  };
}

export function installClient(pluginRoot, client) {
  const { server, dataDir } = sharedPaths(pluginRoot);
  const id = String(client || "").toLowerCase();
  if (id === "cursor") return installCursor(server, dataDir);
  if (id === "codex") return installCodex(server, dataDir);
  if (id === "opencode") return installOpenCode(server, dataDir);
  if (id === "claude" || id === "claude-code") return installClaude(server, dataDir);
  if (id === "claude-desktop") return installClaudeDesktop(server, dataDir);
  if (id === "all") {
    return {
      ok: true,
      results: ["cursor", "codex", "opencode", "claude", "claude-desktop"].map((c) =>
        installClient(pluginRoot, c)
      ),
    };
  }
  return {
    ok: false,
    error: `未知客户端: ${client}（支持 cursor / codex / opencode / claude / claude-desktop / all）`,
  };
}
