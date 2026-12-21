import Cocoa
import WebKit

let kBundleId = "com.cindy.ai-roundtable"
let kPort = 4826
let kURL = URL(string: "http://127.0.0.1:\(kPort)/")!

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
  var window: NSWindow!
  var webView: WKWebView!
  var statusTimer: Timer?

  func applicationDidFinishLaunching(_ notification: Notification) {
    // 单例：已有实例则前置并退出自己
    let others = NSRunningApplication.runningApplications(withBundleIdentifier: kBundleId)
      .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
    if let existing = others.first {
      existing.activate()
      NSApp.terminate(nil)
      return
    }

    NSApp.setActivationPolicy(.regular)
    buildWindow()
    ensureServerThenLoad()
    NSApp.activate(ignoringOtherApps: true)
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag { window.makeKeyAndOrderFront(nil) }
    else { window.makeKeyAndOrderFront(nil) }
    NSApp.activate(ignoringOtherApps: true)
    return true
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  private func buildWindow() {
    let rect = NSRect(x: 0, y: 0, width: 1440, height: 900)
    window = NSWindow(
      contentRect: rect,
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    window.title = "AI 圆桌"
    window.titlebarAppearsTransparent = true
    window.minSize = NSSize(width: 960, height: 640)
    window.center()
    window.setFrameAutosaveName("AIRoundtableMain")
    window.isReleasedWhenClosed = false

    let config = WKWebViewConfiguration()
    config.preferences.setValue(true, forKey: "developerExtrasEnabled")
    webView = WKWebView(frame: rect, configuration: config)
    webView.navigationDelegate = self
    webView.setValue(false, forKey: "drawsBackground")
    window.contentView = webView
    window.makeKeyAndOrderFront(nil)
  }

  private func pluginRoot() -> String {
    let home = NSHomeDirectory()
    let installed = (home as NSString).appendingPathComponent(".gemini/config/plugins/ai-guild-hub")
    let desktop = (home as NSString).appendingPathComponent("Desktop/ai-guild-hub")
    if FileManager.default.fileExists(atPath: (installed as NSString).appendingPathComponent("bin/open-window.sh")) {
      return installed
    }
    return desktop
  }

  private func ensureServerThenLoad() {
    showBootPage("正在启动本地服务…")
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      self?.bootServer()
      var ok = false
      for _ in 0..<40 {
        if self?.healthOK() == true { ok = true; break }
        Thread.sleep(forTimeInterval: 0.35)
      }
      DispatchQueue.main.async {
        if ok {
          self?.webView.load(URLRequest(url: kURL))
          self?.startHealthWatch()
        } else {
          self?.showBootPage("本地服务启动失败（端口 \(kPort)）。\n请查看 /tmp/ai-guild-hub.log\n或重新打开本应用。")
        }
      }
    }
  }

  private func bootServer() {
    let root = pluginRoot()
    let script = (root as NSString).appendingPathComponent("bin/ensure-server.sh")
    let openWindow = (root as NSString).appendingPathComponent("bin/open-window.sh")
    let task = Process()
    if FileManager.default.isExecutableFile(atPath: script) {
      task.executableURL = URL(fileURLWithPath: script)
      task.arguments = ["\(kPort)"]
    } else if FileManager.default.isExecutableFile(atPath: openWindow) {
      // 回落：只用 open-window 的服务部分逻辑——直接 kick launchd + curl
      task.executableURL = URL(fileURLWithPath: "/bin/bash")
      task.arguments = ["-c", """
        LABEL=com.cindy.ai-roundtable.http
        PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
        if [ -f "$PLIST" ]; then
          launchctl bootstrap "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
          launchctl kickstart -k "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
        fi
        """]
    } else {
      return
    }
    task.standardOutput = FileHandle.nullDevice
    task.standardError = FileHandle.nullDevice
    try? task.run()
    task.waitUntilExit()
  }

  private func healthOK() -> Bool {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(kPort)/api/call")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.timeoutInterval = 1.5
    req.httpBody = #"{"name":"app_get_state","arguments":{"refreshGit":false,"refreshUsage":false}}"#.data(using: .utf8)
    var ok = false
    let sem = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: req) { _, resp, _ in
      if let http = resp as? HTTPURLResponse, http.statusCode == 200 { ok = true }
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 2)
    return ok
  }

  private func startHealthWatch() {
    statusTimer?.invalidate()
    statusTimer = Timer.scheduledTimer(withTimeInterval: 8, repeats: true) { [weak self] _ in
      DispatchQueue.global(qos: .utility).async {
        guard let self, !self.healthOK() else { return }
        self.bootServer()
      }
    }
  }

  private func showBootPage(_ message: String) {
    let escaped = message
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: "\n", with: "<br/>")
    let logoSrc: String = {
      let candidates = [
        (pluginRoot() as NSString).appendingPathComponent("assets/logo-mark.png"),
        (Bundle.main.resourcePath! as NSString).appendingPathComponent("logo-mark.png"),
      ]
      for path in candidates where FileManager.default.fileExists(atPath: path) {
        return URL(fileURLWithPath: path).absoluteString
      }
      return "http://127.0.0.1:\(kPort)/assets/logo-mark.png"
    }()
    let html = """
    <html><head><meta charset=utf-8>
    <style>
      html,body{height:100%;margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
      background:radial-gradient(circle at 40% 30%,#eaf4fa,#f3efe8 55%,#e8dfd4);color:#17303a}
      main{min-height:100%;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px}
      img.logo{width:168px;height:168px;object-fit:contain;border-radius:36px;
        box-shadow:0 18px 40px rgba(20,50,60,.16);background:#f4efe8}
      h1{font-size:30px;margin:18px 0 8px;font-weight:800;letter-spacing:.02em}
      p{opacity:.72;line-height:1.6;margin:0}
    </style></head>
    <body><main><div>
      <img class="logo" src="\(logoSrc)" alt="毕方" />
      <h1>AI 圆桌</h1>
      <p>\(escaped)</p>
    </div></main></body></html>
    """
    webView.loadHTMLString(html, baseURL: nil)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    showBootPage("无法打开圆桌页面。\n\(error.localizedDescription)\n稍后会自动重试，或关闭后重新打开。")
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
      self?.ensureServerThenLoad()
    }
  }
}

@main
enum AIRoundtableMain {
  static func main() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
  }
}
