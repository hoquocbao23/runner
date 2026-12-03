// Godi Runner.app — vỏ macOS cho godi-runner: tự chạy server.js, hiện UI trong cửa sổ riêng,
// icon trên menu bar để start/stop nhanh. Quit app = dừng mọi service.
import Cocoa
import WebKit

let runnerPort = Bundle.main.object(forInfoDictionaryKey: "GodiRunnerPort") as? Int ?? 4000
let baseURL = URL(string: "http://localhost:\(runnerPort)")!

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuDelegate,
  WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler
{
  var window: NSWindow!
  var webView: WKWebView!
  var statusItem: NSStatusItem!
  var server: Process?
  var services: [[String: Any]] = []
  var quitting = false

  let runnerDir = Bundle.main.object(forInfoDictionaryKey: "GodiRunnerDir") as? String ?? ""
  let logURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/GodiRunner.log")

  // MARK: - Lifecycle

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMainMenu()
    buildWindow()
    buildStatusItem()
    startServerIfNeeded()
    Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.poll() }
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showWindow()
    return true
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let p = server, p.isRunning else { return .terminateNow }
    let running = services.filter { isActive($0) }.count
    if running > 0 && !quitting {
      let alert = NSAlert()
      alert.messageText = "Thoát Godi Runner?"
      alert.informativeText = "Đang có \(running) service chạy. Thoát sẽ dừng tất cả."
      alert.addButton(withTitle: "Thoát")
      alert.addButton(withTitle: "Huỷ")
      if alert.runModal() != .alertFirstButtonReturn { return .terminateCancel }
    }
    quitting = true
    statusItem.button?.title = " Đang dừng…"
    p.terminate()  // SIGTERM → server.js tự dừng các service rồi thoát
    DispatchQueue.global().async {
      let deadline = Date().addingTimeInterval(12)
      while p.isRunning && Date() < deadline { usleep(100_000) }
      if p.isRunning { kill(p.processIdentifier, SIGKILL) }
      DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: true) }
    }
    return .terminateLater
  }

  // MARK: - Server process

  func startServerIfNeeded() {
    ping { [weak self] ok in
      guard let self else { return }
      // Server đã chạy sẵn (vd. mở từ terminal) → dùng luôn, không spawn thêm.
      if ok { self.webView.load(URLRequest(url: baseURL)); return }
      self.spawnServer()
    }
  }

  func spawnServer() {
    guard FileManager.default.fileExists(atPath: runnerDir + "/server.js") else {
      return showError("Không tìm thấy server.js trong:\n\(runnerDir)\n\nBuild lại app bằng build-app.sh.")
    }
    FileManager.default.createFile(atPath: logURL.path, contents: nil)
    guard let log = try? FileHandle(forWritingTo: logURL) else { return }

    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/zsh")
    // -il: nạp .zprofile + .zshrc để có PATH của node (nvm) và dotnet như trong terminal.
    p.arguments = ["-ilc", "cd '\(runnerDir.replacingOccurrences(of: "'", with: "'\\''"))' && exec node server.js --no-open"]
    var env = ProcessInfo.processInfo.environment
    env["PORT"] = String(runnerPort)
    p.environment = env
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = log
    p.standardError = log
    p.terminationHandler = { [weak self] proc in
      DispatchQueue.main.async { self?.serverExited(proc) }
    }
    do {
      try p.run()
      server = p
      waitForServer(attempts: 100)
    } catch {
      showError("Không chạy được server: \(error.localizedDescription)")
    }
  }

  func waitForServer(attempts: Int) {
    ping { [weak self] ok in
      guard let self else { return }
      if ok { self.webView.load(URLRequest(url: baseURL)); return }
      guard attempts > 0, self.server?.isRunning == true else { return }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.waitForServer(attempts: attempts - 1) }
    }
  }

  func serverExited(_ proc: Process) {
    guard proc === server, !quitting else { return }
    server = nil
    showError("Server đã dừng (code \(proc.terminationStatus)).")
  }

  func restartServer() {
    if let p = server, p.isRunning {
      p.terminationHandler = nil
      p.terminate()
      p.waitUntilExit()
    }
    server = nil
    webView.loadHTMLString(page("<p>Đang khởi động…</p>"), baseURL: nil)
    startServerIfNeeded()
  }

  func ping(_ done: @escaping (Bool) -> Void) {
    var req = URLRequest(url: baseURL.appendingPathComponent("api/services"))
    req.timeoutInterval = 1
    URLSession.shared.dataTask(with: req) { data, resp, _ in
      // Có phản hồi HTTP là coi như server đang chạy (kể cả bản cũ chưa có /api/services).
      let ok = resp is HTTPURLResponse
      if (resp as? HTTPURLResponse)?.statusCode == 200, let data, let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
        DispatchQueue.main.async { self.services = arr; self.updateStatusItem() }
      }
      DispatchQueue.main.async { done(ok) }
    }.resume()
  }

  func poll() {
    ping { [weak self] ok in
      if !ok { self?.services = []; self?.updateStatusItem() }
    }
  }

  func action(_ body: [String: Any]) {
    var req = URLRequest(url: baseURL.appendingPathComponent("api/action"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self?.poll() }
    }.resume()
  }

  // MARK: - Window & web view

  func buildWindow() {
    let config = WKWebViewConfiguration()
    config.userContentController.add(self, name: "runner")
    webView = WKWebView(frame: .zero, configuration: config)
    webView.uiDelegate = self
    webView.navigationDelegate = self
    if #available(macOS 13.3, *) { webView.isInspectable = true }
    webView.setValue(false, forKey: "drawsBackground")  // tránh chớp trắng khi load

    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered, defer: false)
    window.title = "Godi Runner"
    // Thanh tiêu đề cùng màu nền trang (--surface), theo sáng/tối.
    window.titlebarAppearsTransparent = true
    window.backgroundColor = NSColor(name: nil) { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        ? NSColor(red: 0.067, green: 0.075, blue: 0.094, alpha: 1)
        : .white
    }
    window.minSize = NSSize(width: 800, height: 500)
    window.contentView = webView
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.center()
    window.setFrameAutosaveName("GodiRunnerMain")
    webView.loadHTMLString(page("<p>Đang khởi động…</p>"), baseURL: nil)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  @objc func showWindow() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  @objc func reloadPage() {
    if server?.isRunning == true || webView.url?.host == "localhost" { webView.load(URLRequest(url: baseURL)) }
    else { restartServer() }
  }

  func showError(_ msg: String) {
    let esc = msg.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    let tail = (try? String(contentsOf: logURL, encoding: .utf8))?
      .split(separator: "\n", omittingEmptySubsequences: false).suffix(30).joined(separator: "\n") ?? ""
    let tailEsc = tail.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    webView.loadHTMLString(page("""
      <h2>⚠︎ Godi Runner</h2><p style="white-space:pre-wrap">\(esc)</p>
      <button onclick="webkit.messageHandlers.runner.postMessage('restart')">Khởi động lại server</button>
      <p style="color:#8a91a0;margin-top:20px">Log: \(logURL.path)</p><pre>\(tailEsc)</pre>
      """), baseURL: nil)
    showWindow()
  }

  func page(_ body: String) -> String {
    """
    <html><body style="background:#0f1115;color:#d6dae3;font:13px -apple-system;padding:24px">
    <style>button{font:inherit;color:#fff;background:#1d4ed8;border:0;border-radius:6px;padding:6px 14px;cursor:pointer}
    pre{background:#0b0d10;padding:10px;border-radius:6px;font:11px ui-monospace,Menlo;overflow:auto}</style>
    \(body)</body></html>
    """
  }

  func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? String else { return }
    if body == "restart" { restartServer() }
    // UI đổi theme → đổi luôn giao diện cửa sổ (thanh tiêu đề, alert)
    if body.hasPrefix("theme:") {
      switch body.dropFirst(6) {
      case "light": window.appearance = NSAppearance(named: .aqua)
      case "dark": window.appearance = NSAppearance(named: .darkAqua)
      default: window.appearance = nil
      }
    }
  }

  // window.open / target=_blank → mở bằng trình duyệt mặc định
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
               for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
    return nil
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let url = navigationAction.request.url, navigationAction.navigationType == .linkActivated,
       url.host != "localhost" || url.port != runnerPort {
      NSWorkspace.shared.open(url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.beginSheetModal(for: window) { _ in completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Huỷ")
    alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
  }

  // MARK: - Menu bar icon

  func buildStatusItem() {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let img = NSImage(systemSymbolName: "server.rack", accessibilityDescription: "Godi Runner")
    img?.isTemplate = true
    statusItem.button?.image = img
    statusItem.button?.imagePosition = .imageLeading
    let menu = NSMenu()
    menu.delegate = self
    statusItem.menu = menu
    updateStatusItem()
  }

  func isActive(_ s: [String: Any]) -> Bool {
    ["starting", "running", "task", "stopping"].contains(s["status"] as? String ?? "")
  }

  func updateStatusItem() {
    guard !quitting, let button = statusItem?.button else { return }
    if services.isEmpty { button.title = ""; return }
    let running = services.filter { isActive($0) }.count
    let crashed = services.contains { $0["status"] as? String == "crashed" }
    button.title = " \(running)/\(services.count)" + (crashed ? " ⚠︎" : "")
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    menu.addItem(item("Mở Godi Runner", #selector(showWindow)))
    menu.addItem(.separator())
    if services.isEmpty {
      let i = NSMenuItem(title: "Server chưa chạy", action: nil, keyEquivalent: "")
      i.isEnabled = false
      menu.addItem(i)
    } else {
      menu.addItem(item("▶ Start tất cả", #selector(startAll)))
      menu.addItem(item("■ Stop tất cả", #selector(stopAll)))
      menu.addItem(.separator())
      var lastGroup = ""
      for s in services {
        let group = s["group"] as? String ?? ""
        if group != lastGroup {
          if !lastGroup.isEmpty { menu.addItem(.separator()) }
          let h = NSMenuItem(title: group, action: nil, keyEquivalent: "")
          h.isEnabled = false
          menu.addItem(h)
          lastGroup = group
        }
        let status = s["status"] as? String ?? ""
        let external = s["external"] as? Bool ?? false
        let dot = external ? "🔵" : ["running": "🟢", "starting": "🟡", "task": "🟡", "stopping": "🟡", "crashed": "🔴"][status] ?? "⚪️"
        let port = (s["port"] as? Int).map { "  :\($0)" } ?? ""
        let i = item("\(dot)  \(s["name"] as? String ?? "")\(port)", #selector(toggleService(_:)))
        i.representedObject = s["id"]
        i.toolTip = isActive(s) ? "Bấm để dừng" : "Bấm để chạy"
        menu.addItem(i)
      }
    }
    menu.addItem(.separator())
    menu.addItem(item("Thoát Godi Runner", #selector(NSApplication.terminate(_:)), target: NSApp))
  }

  func item(_ title: String, _ sel: Selector, target: AnyObject? = nil) -> NSMenuItem {
    let i = NSMenuItem(title: title, action: sel, keyEquivalent: "")
    i.target = target ?? self
    return i
  }

  @objc func startAll() { action(["action": "startMany", "ids": services.compactMap { $0["id"] }]) }
  @objc func stopAll() { action(["action": "stopMany", "ids": services.compactMap { $0["id"] }]) }
  @objc func toggleService(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String,
          let s = services.first(where: { $0["id"] as? String == id }) else { return }
    action(["action": isActive(s) ? "stop" : "start", "id": id])
  }

  // MARK: - Main menu (cần Edit menu để ⌘C/⌘V hoạt động trong web view)

  func buildMainMenu() {
    let main = NSMenu()
    func sub(_ title: String, _ items: [NSMenuItem]) {
      let m = NSMenu(title: title)
      items.forEach(m.addItem)
      let host = NSMenuItem()
      host.submenu = m
      main.addItem(host)
    }
    func mi(_ t: String, _ a: Selector?, _ k: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let i = NSMenuItem(title: t, action: a, keyEquivalent: k)
      i.keyEquivalentModifierMask = mods
      return i
    }
    sub("Godi Runner", [
      mi("Ẩn Godi Runner", #selector(NSApplication.hide(_:)), "h"),
      .separator(),
      mi("Thoát Godi Runner", #selector(NSApplication.terminate(_:)), "q"),
    ])
    sub("Edit", [
      mi("Undo", Selector(("undo:")), "z"),
      mi("Redo", Selector(("redo:")), "z", [.command, .shift]),
      .separator(),
      mi("Cut", #selector(NSText.cut(_:)), "x"),
      mi("Copy", #selector(NSText.copy(_:)), "c"),
      mi("Paste", #selector(NSText.paste(_:)), "v"),
      mi("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    let reload = mi("Tải lại", #selector(reloadPage), "r")
    reload.target = self
    let restart = mi("Khởi động lại server", #selector(restartServerAction), "r", [.command, .shift])
    restart.target = self
    sub("View", [reload, restart])
    sub("Window", [
      mi("Minimize", #selector(NSWindow.miniaturize(_:)), "m"),
      mi("Close", #selector(NSWindow.performClose(_:)), "w"),
    ])
    NSApp.mainMenu = main
  }

  @objc func restartServerAction() {
    let alert = NSAlert()
    alert.messageText = "Khởi động lại server?"
    alert.informativeText = "Mọi service đang chạy sẽ bị dừng."
    alert.addButton(withTitle: "Khởi động lại")
    alert.addButton(withTitle: "Huỷ")
    if alert.runModal() == .alertFirstButtonReturn { restartServer() }
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
