#!/bin/bash
# 编译「AI 圆桌」原生 Dock App（WKWebView，不依赖 Chrome 窗口）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/macos/Sources/main.swift"
OUT_DIR="$ROOT/macos/build"
APP_DIR="${1:-$HOME/Desktop/AI圆桌.app}"
BIN_NAME="AI圆桌"
BUNDLE_ID="com.cindy.ai-roundtable"

mkdir -p "$OUT_DIR"
swiftc -O -parse-as-library \
  -framework Cocoa -framework WebKit \
  -o "$OUT_DIR/$BIN_NAME" \
  "$SRC"

# 组装 .app
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp "$OUT_DIR/$BIN_NAME" "$APP_DIR/Contents/MacOS/$BIN_NAME"
chmod +x "$APP_DIR/Contents/MacOS/$BIN_NAME"
cp "$ROOT/assets/AppIcon.icns" "$APP_DIR/Contents/Resources/AppIcon.icns"
cp "$ROOT/assets/logo-mark.png" "$APP_DIR/Contents/Resources/logo-mark.png" 2>/dev/null || true
cp "$ROOT/assets/logo-chip.png" "$APP_DIR/Contents/Resources/logo-chip.png" 2>/dev/null || true
cp "$ROOT/assets/logo-lockup.png" "$APP_DIR/Contents/Resources/logo-lockup.png" 2>/dev/null || true

cat >"$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleDisplayName</key><string>AI圆桌</string>
  <key>CFBundleExecutable</key><string>${BIN_NAME}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>AI圆桌</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.8.0</string>
  <key>CFBundleVersion</key><string>0.8.0</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>${BUNDLE_ID}</string>
      <key>CFBundleURLSchemes</key>
      <array><string>ai-roundtable</string></array>
    </dict>
  </array>
</dict>
</plist>
EOF

# 清掉旧签名缓存，方便 Dock 识别新包
xattr -cr "$APP_DIR" 2>/dev/null || true
codesign --force --deep --sign - "$APP_DIR" 2>/dev/null || true

echo "已生成: $APP_DIR"
echo "用法: 打开一次后，右键 Dock 图标 →「选项」→「在程序坞中保留」"
