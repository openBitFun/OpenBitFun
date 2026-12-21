#!/bin/bash
# 只确保 HTTP 服务就绪，不打开 Chrome（给原生 Dock App 用）
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INSTALLED="/Users/cindy/.gemini/config/plugins/ai-guild-hub"
if [ -d "$INSTALLED/data" ] && [ -f "$INSTALLED/bin/server.mjs" ]; then
  PLUGIN_ROOT="$INSTALLED"
fi
PORT="${1:-4826}"
URL_BASE="http://127.0.0.1:$PORT"
LABEL="com.cindy.ai-roundtable.http"
PLIST_SRC="$PLUGIN_ROOT/launchd/${LABEL}.plist"
PLIST_DST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
NODE_BIN="/usr/local/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(/usr/bin/env which node 2>/dev/null || echo /usr/bin/node)"
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"

health_ok() {
  /usr/bin/curl -sf -m 2 -X POST "$URL_BASE/api/call" \
    -H 'Content-Type: application/json' \
    -d '{"name":"app_get_state","arguments":{"refreshGit":false,"refreshUsage":false}}' \
    >/dev/null 2>&1
}

if health_ok; then
  exit 0
fi

mkdir -p "$(dirname "$PLIST_DST")"
if [ -f "$PLIST_SRC" ]; then
  /usr/bin/sed \
    -e "s|/usr/local/bin/node|${NODE_BIN}|g" \
    -e "s|/Users/cindy/.gemini/config/plugins/ai-guild-hub|${PLUGIN_ROOT}|g" \
    "$PLIST_SRC" >"$PLIST_DST"
fi

# 清掉残留 HTTP 监听后再交 launchd
for pid in $(/usr/sbin/lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true); do
  args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  if echo "$args" | grep -q -- "--http="; then
    kill "$pid" 2>/dev/null || true
  fi
done
sleep 0.25

launchctl bootout "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DST" >/dev/null 2>&1 \
  || launchctl load -w "$PLIST_DST" >/dev/null 2>&1 \
  || true
launchctl kickstart -k "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true

for i in $(seq 1 30); do
  if health_ok; then exit 0; fi
  sleep 0.35
done
exit 1
