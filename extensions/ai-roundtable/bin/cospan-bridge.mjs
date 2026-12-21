/**
 * AI 圆桌 → 本机真实 Harness。
 * 只调用已安装的 Cospan / OpenCode CLI，不伪造派发成功。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AGENT_HARNESS = {
  antigravity: { to: "agy", label: "Antigravity" },
  codex: { to: "codex", label: "Codex" },
  "grok-bot": { to: "grok", label: "Grok" },
  openbitfun: { to: "claude", label: "Claude Code" },
  today: { to: "claude", label: "Claude Code" },
  muse: { to: "agy", label: "Antigravity" },
  opencode: { to: "dsh", label: "DSH", prefer: "auto" },
};

const BIN_CANDIDATES = {
  agy: ["AGY_BIN", path.join(os.homedir(), ".local/bin/agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy"],
  codex: ["CODEX_BIN", path.join(os.homedir(), ".local/bin/codex"), "/usr/local/bin/codex", "/opt/homebrew/bin/codex", "/Applications/Codex.app/Contents/Resources/codex"],
  claude: ["CLAUDE_BIN", path.join(os.homedir(), ".local/bin/claude"), "/usr/local/bin/claude", "/opt/homebrew/bin/claude"],
  dsh: ["DSH_BIN", "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh", path.join(os.homedir(), ".local/bin/dsh"), "/opt/homebrew/bin/dsh"],
  grok: ["GROK_BIN", path.join(os.homedir(), ".grok/bin/grok"), path.join(os.homedir(), ".local/bin/grok"), "/opt/homebrew/bin/grok"],
  opencode: ["OPENCODE_BIN", path.join(os.homedir(), ".opencode/bin/opencode"), path.join(os.homedir(), ".local/bin/opencode"), "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"],
};

const DIRECT_DIR = path.join(os.homedir(), ".cospan", "guild-direct");
const PING_PROMPT = (assignee, cwd) =>
  `仅回复一行 JSON：{"ok":true,"agent":"${assignee}","cwd":"${cwd}","note":"已连通 AI 圆桌"}，不要修改任何文件`;

let grokSdkCache = { at: 0, value: null };

function existsFile(file) {
  try {
    return Boolean(file) && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveBin(target) {
  for (const item of BIN_CANDIDATES[target] || []) {
    const file = item.endsWith("_BIN") ? (process.env[item] || "") : item;
    if (existsFile(file)) return file;
  }
  return null;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function cospanScript() {
  const script = path.join(os.homedir(), ".cospan", "repo", "bin", "cospan.mjs");
  return fs.existsSync(script) ? script : null;
}

function probeGrokSdkUncached() {
  const res = spawnSync(
    process.execPath,
    ["-e", "try{process.stdout.write(require.resolve('@grok/agent-sdk/package.json'))}catch(e){process.stderr.write(e.message);process.exit(1)}"],
    { encoding: "utf8", timeout: 4000 }
  );
  if (res.status !== 0) {
    const detail = (res.stderr || res.error?.message || "模块不可解析").split("\n")[0].trim().slice(0, 180);
    return {
      available: false,
      binary: null,
      reason: `未找到可执行的 @grok/agent-sdk CLI（${detail}）`,
    };
  }
  const pkgPath = (res.stdout || "").trim();
  let binary = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const bin = pkg.bin;
    const rel = typeof bin === "string" ? bin : bin && (bin.grok || Object.values(bin)[0]);
    if (rel) {
      const full = path.resolve(path.dirname(pkgPath), rel);
      if (existsFile(full)) binary = full;
    }
  } catch {
    binary = null;
  }
  if (!binary) {
    return { available: false, binary: null, reason: "已解析 @grok/agent-sdk，但包内没有可执行 CLI" };
  }
  return { available: true, binary, reason: "" };
}

function probeGrokSdk() {
  if (grokSdkCache.value && Date.now() - grokSdkCache.at < 60_000) return grokSdkCache.value;
  const value = probeGrokSdkUncached();
  grokSdkCache = { at: Date.now(), value };
  return value;
}

function resolveOpenCodeRoute(script, bins) {
  const preference = String(process.env.AI_GUILD_OPENCODE_TARGET || "auto").toLowerCase();
  const native = bins.opencode;
  const dsh = bins.dsh;
  const cospanReady = Boolean(script && dsh);
  if (preference === "dsh") {
    return cospanReady
      ? { dispatchable: true, to: "dsh", via: "dsh", direct: false, label: "DSH", binary: dsh, reason: "", preference }
      : { dispatchable: false, to: "dsh", via: "dsh", direct: false, label: "DSH", binary: dsh, preference, reason: !script ? "未找到 ~/.cospan/repo" : "本机没有 DSH 命令行" };
  }
  if (preference === "opencode" || (preference === "auto" && native)) {
    if (native) {
      return { dispatchable: true, to: "opencode", via: "native", direct: true, label: "OpenCode", binary: native, reason: "", preference, fallback: dsh || "" };
    }
    return { dispatchable: false, to: "opencode", via: "native", direct: true, label: "OpenCode", binary: null, preference, reason: "本机没有 OpenCode 命令行" };
  }
  if (cospanReady) {
    return { dispatchable: true, to: "dsh", via: "dsh", direct: false, label: "DSH", binary: dsh, reason: "", preference };
  }
  return {
    dispatchable: false,
    to: "dsh",
    via: "dsh",
    direct: false,
    label: "DSH",
    binary: dsh,
    preference,
    reason: !script ? "未找到 ~/.cospan/repo" : native ? "" : "本机没有 OpenCode 命令行，也没有 DSH",
  };
}

export function harnessAvailability() {
  const script = cospanScript();
  const bins = Object.fromEntries(Object.keys(BIN_CANDIDATES).map((id) => [id, resolveBin(id)]));
  const sdk = probeGrokSdk();
  const targets = {};
  for (const id of Object.keys(BIN_CANDIDATES)) {
    if (id === "opencode") {
      targets[id] = { binary: bins[id], dispatchable: Boolean(bins[id]), via: "native" };
      continue;
    }
    const binary = bins[id];
    targets[id] = {
      binary,
      dispatchable: Boolean(script && binary),
      reason: !script ? "未找到 ~/.cospan/repo" : !binary ? `本机没有 ${id} 命令行` : "",
    };
  }
  targets.grok.sdk = sdk;
  if (!bins.grok) {
    targets.grok.reason = sdk.available
      ? "已发现 @grok/agent-sdk，但 Cospan 仍需要 ~/.grok/bin/grok 才能派发"
      : `本机没有 Grok 命令行；${sdk.reason}`;
    targets.grok.dispatchable = false;
  }

  const agents = {};
  for (const [agent, spec] of Object.entries(AGENT_HARNESS)) {
    if (agent === "opencode") {
      agents[agent] = resolveOpenCodeRoute(script, bins);
      continue;
    }
    const binary = bins[spec.to];
    const row = {
      dispatchable: Boolean(script && binary),
      to: spec.to,
      via: "cospan",
      direct: false,
      label: spec.label,
      binary,
      reason: !script ? "未找到 ~/.cospan/repo" : !binary ? `本机没有 ${spec.label} 命令行` : "",
    };
    if (agent === "grok-bot") {
      row.sdk = sdk;
      if (!binary) {
        row.reason = sdk.available
          ? "已发现 @grok/agent-sdk，但 Cospan 仍需要 grok 命令行才能派发"
          : `本机没有 Grok 命令行；${sdk.reason}`;
      }
    }
    agents[agent] = row;
  }
  return { installed: Boolean(script), cli: script, targets, agents };
}

function configuredCodexModel() {
  try {
    const text = fs.readFileSync(path.join(os.homedir(), ".codex", "config.toml"), "utf8");
    const match = text.match(/^model\s*=\s*"([^"]+)"/m);
    return match?.[1] || "";
  } catch {
    return "";
  }
}

function runCospan(args, cwd, timeout = 20000) {
  const script = cospanScript();
  if (!script) return { ok: false, error: "未安装 Cospan", stdout: "", stderr: "", status: null };
  const extra = [path.join(os.homedir(), ".local/bin"), path.join(os.homedir(), ".opencode/bin"), path.join(os.homedir(), ".grok/bin")];
  const dsh = resolveBin("dsh");
  if (dsh) extra.push(path.dirname(dsh));
  let res;
  try {
    res = spawnSync(process.execPath, [script, ...args], {
      cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
      encoding: "utf8",
      timeout,
      maxBuffer: 2_000_000,
      detached: true,
      env: { ...process.env, PATH: [...extra, "/usr/local/bin", "/opt/homebrew/bin", process.env.PATH || ""].join(path.delimiter) },
    });
  } catch (error) {
    return { ok: false, stdout: "", stderr: "", status: null, error: String(error?.message || error) };
  }
  const stdout = res.stdout || "";
  const stderr = res.stderr || "";
  const failed = res.error || res.status !== 0;
  return {
    ok: !failed,
    stdout,
    stderr,
    status: res.status,
    error: res.error ? String(res.error.message || res.error) : "",
  };
}

function parseJobLine(stdout) {
  const line = String(stdout || "").trim().split("\n").filter(Boolean).pop() || "";
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function clip(value, max = 500) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalizeJob(job, jobId) {
  const raw = String(job.status || "");
  const reason = String(job.reason || job.error || job.last_error || "");
  let status = raw || "failed";
  if (raw === "error" || raw === "crashed") status = "failed";
  if (raw !== "done" && (raw === "timeout" || /timeout/i.test(reason))) status = "timeout";
  let output = "";
  if (job.result_file && existsFile(job.result_file)) {
    try {
      output = fs.readFileSync(job.result_file, "utf8");
    } catch {
      output = "";
    }
  }
  const started = Date.parse(job.started_at || "");
  const finished = Date.parse(job.finished_at || "");
  const latencyMs = Number.isFinite(started)
    ? (Number.isFinite(finished) ? finished : Date.now()) - started
    : null;
  return {
    ok: status === "done",
    jobId: job.id || jobId,
    status,
    rawStatus: raw,
    output: clip(output, 2000),
    error: clip(reason, 400),
    latencyMs,
    target: job.target || "",
  };
}

function readDirectJob(jobId) {
  const file = path.join(DIRECT_DIR, `${jobId}.json`);
  if (!existsFile(file)) return null;
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  let output = "";
  if (meta.log && existsFile(meta.log)) {
    try {
      output = fs.readFileSync(meta.log, "utf8");
    } catch {
      output = "";
    }
  }
  let status = meta.status || "running";
  if (status === "running" && !pidAlive(meta.pid)) status = output ? "failed" : "failed";
  const started = Date.parse(meta.startedAt || "");
  const finished = Date.parse(meta.finishedAt || "");
  return {
    ok: status === "done",
    jobId,
    status,
    rawStatus: meta.status || status,
    output: clip(output, 2000),
    error: status === "failed" ? clip(output || `退出码 ${meta.exitCode}`, 400) : "",
    latencyMs: Number.isFinite(started) ? (Number.isFinite(finished) ? finished : Date.now()) - started : null,
    target: "opencode",
  };
}

export function readHarnessJob(jobId, cwd) {
  if (!jobId) return null;
  if (String(jobId).startsWith("direct-")) return readDirectJob(jobId);
  const run = runCospan(["status", jobId], cwd, 20000);
  const text = (run.stdout || "").trim();
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    return normalizeJob(JSON.parse(text.slice(start)), jobId);
  } catch {
    return null;
  }
}

function startDirectJob({ binary, args, cwd, label }) {
  try {
    fs.mkdirSync(DIRECT_DIR, { recursive: true });
    const id = `direct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const log = path.join(DIRECT_DIR, `${id}.log`);
    const metaPath = path.join(DIRECT_DIR, `${id}.json`);
    const fd = fs.openSync(log, "a");
    const child = spawn(binary, args, {
      cwd,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    const meta = {
      id,
      pid: child.pid,
      log,
      cwd,
      binary,
      startedAt: new Date().toISOString(),
      status: "running",
      exitCode: null,
      finishedAt: null,
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    child.on("exit", (code) => {
      const next = {
        ...meta,
        status: code === 0 ? "done" : "failed",
        exitCode: code,
        finishedAt: new Date().toISOString(),
      };
      try { fs.writeFileSync(metaPath, JSON.stringify(next)); } catch { /* 回传以文件为准 */ }
      try { fs.closeSync(fd); } catch { /* already closed */ }
    });
    child.unref();
    return { ok: true, jobId: id, target: "opencode", status: "running", cwd, label };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

export function dispatchToHarness({ assignee, taskId, title, description, localPath, lane, promptOverride, readonly = false, timeout = "20m" }) {
  const agent = harnessAvailability().agents[assignee];
  if (!agent?.dispatchable) return { ok: false, error: agent?.reason || "无法派发" };
  const cwd = localPath && fs.existsSync(localPath) ? localPath : os.homedir();
  const prompt = promptOverride || [
    lane
      ? `你是 AI 圆桌任务 ${taskId} 的后台并行审查第 ${lane} 路。主座继续改代码、跑测试，不要打断主座。`
      : `你正在 AI 圆桌领取任务 ${taskId}。`,
    `标题：${title}`,
    description ? `说明：${description}` : "",
    localPath ? `项目目录：${localPath}` : "",
    "做完后用简短中文总结结果，并列出改过的文件。",
  ].filter(Boolean).join("\n");
  if (agent.direct) {
    return startDirectJob({
      binary: agent.binary,
      args: ["run", "--format", "json", "--pure", "--dir", cwd, prompt],
      cwd,
      label: agent.label,
    });
  }
  const args = ["send", "--to", agent.to, "--json", "--timeout", timeout, "--prompt", prompt];
  if (readonly) args.splice(3, 0, "--readonly");
  if (agent.to === "codex") {
    const model = configuredCodexModel();
    const at = args.indexOf("--prompt");
    if (model && at >= 0) args.splice(at, 0, "--model", model);
  }
  const run = runCospan(args, cwd, 20000);
  const parsed = parseJobLine(run.stdout);
  if (!parsed?.job_id) {
    return { ok: false, error: clip(run.error || run.stderr || run.stdout || "Cospan 没有返回任务编号", 400) };
  }
  return {
    ok: true,
    jobId: parsed.job_id,
    target: parsed.target || agent.to,
    status: parsed.status || "running",
    cwd,
    label: agent.label,
  };
}

export async function pingHarness(assignee, cwd) {
  const started = Date.now();
  const agent = harnessAvailability().agents[assignee];
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  if (!agent?.dispatchable) {
    return {
      ok: false,
      assignee,
      error: agent?.reason || "无法派发",
      latencyMs: Date.now() - started,
      jobId: "",
      output: "",
      status: "unavailable",
    };
  }
  const prompt = PING_PROMPT(assignee, dir);
  if (agent.direct) {
    const res = spawnSync(agent.binary, ["run", "--format", "json", "--pure", "--dir", dir, prompt], {
      cwd: dir,
      encoding: "utf8",
      timeout: 90_000,
      maxBuffer: 2_000_000,
    });
    const latencyMs = Date.now() - started;
    const output = clip(res.stdout || "", 500);
    const error = clip(res.error?.message || res.stderr || "", 400);
    const ok = res.status === 0 && !res.error;
    return { ok, assignee, latencyMs, jobId: "", output, error: ok ? "" : (error || output || "OpenCode 没有返回"), status: ok ? "done" : "failed", cwd: dir };
  }
  const sent = dispatchToHarness({
    assignee,
    taskId: "ping",
    title: "试连",
    description: prompt,
    localPath: dir,
    promptOverride: prompt,
    readonly: true,
    timeout: "90s",
  });
  if (!sent.ok) {
    return { ok: false, assignee, error: sent.error, latencyMs: Date.now() - started, jobId: "", output: "", status: "failed", cwd: dir };
  }
  const deadline = Date.now() + 90_000;
  let live = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    live = readHarnessJob(sent.jobId, dir);
    if (live && live.status && live.status !== "running") break;
  }
  const output = clip(live?.output || "", 500);
  const latencyMs = Date.now() - started;
  const status = live?.status || "timeout";
  const ok = status === "done";
  const quoted = String(output || "").match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/);
  const extracted = quoted ? quoted[1].replace(/\\"/g, "\"").replace(/\\n/g, " ") : "";
  const error = ok ? "" : clip(extracted || live?.error || output || (status === "timeout" ? "试连超时" : "试连未完成"), 400);
  return { ok, assignee, latencyMs, jobId: sent.jobId, output, error, status, cwd: dir, target: sent.target };
}
