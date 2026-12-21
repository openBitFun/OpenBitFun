/**
 * Feishu / Slack webhook bridge for AI Guild Hub battle reports & Gate notices.
 * Zero npm deps — uses Node native fetch.
 */

import fs from "node:fs";
import path from "node:path";

export function defaultBridgeConfig() {
  return {
    enabled: false,
    feishuWebhook: "",
    slackWebhook: "",
    events: ["publish_task", "submit_result", "pass_gate", "blocked", "daily_digest"],
  };
}

export function loadBridgeConfig(dataDir) {
  const file = path.join(dataDir, "bridge.json");
  const base = defaultBridgeConfig();
  if (!fs.existsSync(file)) return { ...base, file };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      ...base,
      ...parsed,
      events: Array.isArray(parsed.events) ? parsed.events : base.events,
      file,
    };
  } catch {
    return { ...base, file };
  }
}

export function saveBridgeConfig(dataDir, patch = {}) {
  const current = loadBridgeConfig(dataDir);
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    feishuWebhook:
      patch.feishuWebhook !== undefined ? String(patch.feishuWebhook || "").trim() : current.feishuWebhook,
    slackWebhook:
      patch.slackWebhook !== undefined ? String(patch.slackWebhook || "").trim() : current.slackWebhook,
    events: Array.isArray(patch.events) ? patch.events : current.events,
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "bridge.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return { ...next, file };
}

function maskUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    const tail = u.pathname.slice(-8);
    return `${u.origin}/***/${tail}`;
  } catch {
    return "(invalid url)";
  }
}

export function bridgeStatus(cfg) {
  return {
    enabled: Boolean(cfg.enabled),
    feishuConfigured: Boolean(cfg.feishuWebhook),
    slackConfigured: Boolean(cfg.slackWebhook),
    feishuWebhook: maskUrl(cfg.feishuWebhook),
    slackWebhook: maskUrl(cfg.slackWebhook),
    events: cfg.events || [],
    file: cfg.file,
  };
}

function buildText(event, payload = {}) {
  switch (event) {
    case "publish_task":
      return `新任务 ${payload.taskId || ""} → @${payload.assignee || "?"}\n${payload.title || ""}${
        payload.localPath ? `\n${payload.localPath}` : ""
      }`;
    case "submit_result":
      return `${payload.taskId || ""} 提交验收\n@${payload.assignee || "?"}：${payload.summary || ""}`;
    case "pass_gate":
      return `${payload.taskId || ""} 验收通过\n@${payload.assignee || "?"} +${payload.xp || 0} XP`;
    case "blocked":
      return `阻塞 ${payload.taskId || ""}\n@${payload.assignee || "?"}：${payload.text || ""}`;
    case "post_chat":
      return `${payload.channel || "#总控大厅"} · ${payload.sender || "user"}\n${payload.text || ""}`;
    case "daily_digest":
      return `AI 圆桌\n进行中 ${payload.inProgress ?? "-"} · 待验收 ${payload.reviewGate ?? "-"} · 已完成 ${payload.done ?? "-"}\nToken ${payload.totalTokens ?? "-"}`;
    case "test":
      return `桥接测试成功\n${payload.note || new Date().toISOString()}`;
    default:
      return `${event}\n${typeof payload === "string" ? payload : JSON.stringify(payload)}`;
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text().catch(() => "");
  return { ok: res.ok, status: res.status, body: text.slice(0, 300) };
}

export async function dispatchBridge(dataDir, event, payload = {}) {
  const cfg = loadBridgeConfig(dataDir);
  if (!cfg.enabled && event !== "test") {
    return { skipped: true, reason: "bridge disabled" };
  }
  if (event !== "test" && Array.isArray(cfg.events) && !cfg.events.includes(event)) {
    return { skipped: true, reason: `event ${event} not subscribed` };
  }

  const text = buildText(event, payload);
  const deliveries = [];

  if (cfg.feishuWebhook) {
    try {
      const r = await postJson(cfg.feishuWebhook, {
        msg_type: "text",
        content: { text },
      });
      deliveries.push({ channel: "feishu", ...r });
    } catch (err) {
      deliveries.push({
        channel: "feishu",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (cfg.slackWebhook) {
    try {
      const r = await postJson(cfg.slackWebhook, { text });
      deliveries.push({ channel: "slack", ...r });
    } catch (err) {
      deliveries.push({
        channel: "slack",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!deliveries.length) {
    return { skipped: true, reason: "no webhook configured", text };
  }

  return {
    ok: deliveries.some((d) => d.ok),
    event,
    text,
    deliveries,
  };
}

/** Fire-and-forget wrapper so tool handlers stay sync-friendly */
export function notifyBridge(dataDir, event, payload = {}) {
  return dispatchBridge(dataDir, event, payload).catch((err) => ({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  }));
}
