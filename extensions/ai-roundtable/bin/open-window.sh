#!/bin/bash
# 以独立窗口打开「AI 圆桌」：用 launchd 常驻 HTTP，避免服务悄悄退出导致 Failed to fetch
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INSTALLED="/Users/cindy/.gemini/config/plugins/ai-guild-hub"
if [ -d "$INSTALLED/data" ] && [ -f "$INSTALLED/bin/server.mjs" ]; then
  PLUGIN_ROOT="$INSTALLED"
fi
PORT="${1:-4826}"
URL_BASE="http://127.0.0.1:$PORT"
LOG_FILE="/tmp/ai-guild-hub.log"
CHROME_PROFILE="${HOME}/Library/Application Support/AI圆桌/chrome-profile"
LABEL="com.cindy.ai-roundtable.http"
PLIST_SRC="$PLUGIN_ROOT/launchd/${LABEL}.plist"
PLIST_DST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
NODE_BIN="/usr/local/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(/usr/bin/env which node 2>/dev/null || echo /usr/bin/node)"

export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"

listener_pids() {
  /usr/sbin/lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true
}

health_ok() {
  /usr/bin/curl -sf -m 2 -X POST "$URL_BASE/api/call" \
    -H 'Content-Type: application/json' \
    -d '{"name":"app_get_state","arguments":{"refreshGit":false,"refreshUsage":false}}' \
    >/dev/null 2>&1
}

ensure_plist() {
  mkdir -p "$(dirname "$PLIST_DST")"
  # 始终从插件目录同步最新 plist（路径固定到 INSTALLED/PLUGIN）
  if [ -f "$PLIST_SRC" ]; then
    # 按本机 node / plugin 路径重写
    /usr/bin/sed \
      -e "s|/usr/local/bin/node|${NODE_BIN}|g" \
      -e "s|/Users/cindy/.gemini/config/plugins/ai-guild-hub|${PLUGIN_ROOT}|g" \
      "$PLIST_SRC" >"$PLIST_DST"
  else
    /bin/cat >"$PLIST_DST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${PLUGIN_ROOT}/bin/server.mjs</string>
    <string>--data_dir=${PLUGIN_ROOT}/data</string>
    <string>--html=${PLUGIN_ROOT}/ui/app.html</string>
    <string>--http=${PORT}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>StandardOutPath</key><string>${LOG_FILE}</string>
  <key>StandardErrorPath</key><string>${LOG_FILE}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
</dict>
</plist>
EOF
  fi
}

boot_service() {
  ensure_plist
  # 卸掉可能占端口的临时 nohup 进程（只动 --http=）
  for pid in $(listener_pids); do
    args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    if echo "$args" | grep -q -- "--http="; then
      # 若已是 launchd 管的，留给 kickstart
      :
    fi
  done
  launchctl bootout "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
  # 清掉非 launchd 残留 HTTP，避免 EADDRINUSE
  for pid in $(listener_pids); do
    args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    if echo "$args" | grep -q -- "--http="; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  sleep 0.3
  launchctl bootstrap "gui/$(id -u)" "$PLIST_DST" >/dev/null 2>&1 \
    || launchctl load -w "$PLIST_DST" >/dev/null 2>&1 \
    || true
  launchctl kickstart -k "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
}

if ! health_ok; then
  boot_service
  READY=0
  for i in $(seq 1 30); do
    if health_ok; then READY=1; break; fi
    if [ "$i" -eq 10 ] || [ "$i" -eq 20 ]; then
      launchctl kickstart -k "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
    fi
    sleep 0.4
  done
  if [ "$READY" != "1" ]; then
    /usr/bin/osascript -e 'display alert "AI 圆桌" message "本地服务未能启动（127.0.0.1:'"$PORT"'）。请查看 /tmp/ai-guild-hub.log"' >/dev/null 2>&1 || true
    echo "AI 圆桌服务未就绪，见 $LOG_FILE" >&2
    exit 1
  fi
fi

# 固定 App URL（不要每次 ?boot=时间戳，否则 Chrome 会当成新应用窗口狂开）
APP_URL="$URL_BASE/"
CDP_PORT=4827
mkdir -p "$CHROME_PROFILE"

profile_running() {
  /usr/bin/pgrep -f "AI圆桌/chrome-profile" >/dev/null 2>&1
}

# 通过 CDP 只留 1 个圆桌页面，并激活它
singleton_via_cdp() {
  /usr/bin/python3 - "$CDP_PORT" "$APP_URL" <<'PY'
import json, sys, urllib.request, urllib.error
port, app_url = sys.argv[1], sys.argv[2]
base = f"http://127.0.0.1:{port}"
try:
    tabs = json.load(urllib.request.urlopen(base + "/json/list", timeout=1.5))
except Exception:
    sys.exit(2)
pages = [t for t in tabs if t.get("type") == "page" and "127.0.0.1:4826" in (t.get("url") or "")]
if not pages:
    sys.exit(3)
keep, *extras = pages
for t in extras:
    tid = t.get("id")
    if not tid:
        continue
    try:
        urllib.request.urlopen(base + "/json/close/" + tid, timeout=1)
    except Exception:
        pass
# activate / focus
try:
    urllib.request.urlopen(base + "/json/activate/" + keep["id"], timeout=1)
except Exception:
    pass
# bring to front via open the same app url through existing browser if needed
print(keep.get("id", "ok"))
sys.exit(0)
PY
}

open_chrome_app() {
  local app_name="$1"
  local bin_path="$2"
  # 直接调浏览器二进制 + 同一 user-data-dir + 固定远程调试口，便于单例收口
  if [ -x "$bin_path" ]; then
    nohup "$bin_path" \
      --user-data-dir="$CHROME_PROFILE" \
      --remote-debugging-port="$CDP_PORT" \
      --app="$APP_URL" \
      --window-size=1440,900 \
      >/dev/null 2>&1 &
  else
    open -a "$app_name" --args \
      --user-data-dir="$CHROME_PROFILE" \
      --remote-debugging-port="$CDP_PORT" \
      --app="$APP_URL" \
      --window-size=1440,900
  fi
}

CHROME_BIN=""
APP_NAME=""
if [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then
  CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  APP_NAME="Google Chrome"
elif [ -x "/Applications/Chromium.app/Contents/MacOS/Chromium" ]; then
  CHROME_BIN="/Applications/Chromium.app/Contents/MacOS/Chromium"
  APP_NAME="Chromium"
fi

if [ -n "$CHROME_BIN" ]; then
  if profile_running; then
    if singleton_via_cdp; then
      # 已收拢多余页；前置 Chrome（独立 profile 进程名仍是 Google Chrome）
      /usr/bin/osascript -e 'tell application "System Events" to set frontmost of first process whose name is "'"$APP_NAME"'" to true' >/dev/null 2>&1 || true
    else
      # 旧窗口没有调试口（以前开的）→ 关掉整个 profile 进程，只留一个新窗口
      /usr/bin/pkill -f "AI圆桌/chrome-profile" >/dev/null 2>&1 || true
      sleep 0.55
      open_chrome_app "$APP_NAME" "$CHROME_BIN"
    fi
  else
    open_chrome_app "$APP_NAME" "$CHROME_BIN"
  fi
else
  open "$APP_URL"
fi
