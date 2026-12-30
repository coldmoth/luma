import AppKit
import Foundation
import Darwin

final class Launcher: NSObject, NSApplicationDelegate {
    let fm = FileManager.default
    let program = Bundle.main.resourceURL!.appendingPathComponent("program")
    lazy var python = program.appendingPathComponent("python/bin/python3")
    lazy var data: URL = {
        if let value = ProcessInfo.processInfo.environment["LUMA_DATA_DIR"], !value.isEmpty { return URL(fileURLWithPath: value, isDirectory: true) }
        return fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/LUMA")
    }()
    lazy var settings = data.appendingPathComponent("settings.json")
    lazy var log = data.appendingPathComponent("launcher.log")
    var item: NSStatusItem!
    var child: Process?
    var port = 8080
    var mode = "artnet"
    var status = "Запуск…"
    var generation = 0
    var opened = false
    var stopping = false
    var signalSources: [DispatchSourceSignal] = []
    var url: URL { URL(string: "http://127.0.0.1:\(port)")! }
    var env: [String: String] {
        var e = ProcessInfo.processInfo.environment
        e["LUMA_DATA_DIR"] = data.path
        e["PYTHONPATH"] = "\(program.path):\(program.appendingPathComponent("lib").path)"
        e["PYTHONNOUSERSITE"] = "1"; e["PYTHONUTF8"] = "1"; e["PYTHONDONTWRITEBYTECODE"] = "1"
        return e
    }
    func setting(_ args: [String]) -> String? {
        let p = Process(); p.executableURL = python
        p.arguments = ["-m", "ma2panel.artnet_settings", "--settings", settings.path] + args
        p.environment = env; p.currentDirectoryURL = program
        let pipe = Pipe(); p.standardOutput = pipe; p.standardError = FileHandle.nullDevice
        do { try p.run(); let output = pipe.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit(); return p.terminationStatus == 0 ? String(data: output, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) : nil } catch { return nil }
    }
    func readSettings() {
        port = setting(["--get-port"]).flatMap(Int.init).flatMap { (1...65535).contains($0) ? $0 : nil } ?? 8080
        mode = setting(["--get-mode"]) ?? "artnet"
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        do { try fm.createDirectory(at: data, withIntermediateDirectories: true) } catch { NSApp.terminate(nil); return }
        readSettings()
        if let id = Bundle.main.bundleIdentifier, NSRunningApplication.runningApplications(withBundleIdentifier: id).contains(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) { NSWorkspace.shared.open(url); NSApp.terminate(nil); return }
        if !fm.fileExists(atPath: settings.path) { _ = setting(["--set-mode", "artnet", "--ensure-lan-bind"]) }
        let config = data.appendingPathComponent("config.json"), example = program.appendingPathComponent("config.example.json")
        if !fm.fileExists(atPath: config.path), fm.fileExists(atPath: example.path) { try? fm.copyItem(at: example, to: config) }
        readSettings()
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = icon()
        item.button?.toolTip = "LUMA"
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }; source.resume(); signalSources.append(source)
        }
        start()
    }
    func icon() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            NSColor.black.setStroke(); let path = NSBezierPath(); path.lineWidth = 1.8; path.lineCapStyle = .round; path.lineJoinStyle = .round
            for (x, y, end) in [(5.0, 20.0, 19.0), (10.0, 15.0, 19.0), (15.0, 10.0, 19.0)] {
                path.move(to: NSPoint(x: x * 0.75, y: 20 * 0.75)); path.line(to: NSPoint(x: x * 0.75, y: (24-y) * 0.75)); path.line(to: NSPoint(x: end * 0.75, y: (24-y) * 0.75))
            }; path.stroke(); return true
        }; image.isTemplate = true; return image
    }
    func menu() {
        let m = NSMenu(); let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let title = m.addItem(withTitle: "LUMA v\(version) · \(status)", action: nil, keyEquivalent: ""); title.isEnabled = false
        add(m, "Открыть в браузере", #selector(openBrowser)); add(m, "Скопировать адрес", #selector(copyAddress)); m.addItem(.separator())
        let modes = NSMenu(); for (label, value) in [("Art-Net / sACN (дом и зал)", "artnet"), ("grandMA2 (пульт / onPC)", "ma2"), ("Демо (Mock)", "mock")] {
            if value == "mock" && fm.fileExists(atPath: program.appendingPathComponent("ma2panel/HALL_TRIAL").path) { continue }
            let entry = add(modes, label, #selector(changeMode(_:))); entry.representedObject = value; entry.state = value == mode ? .on : .off
        }
        let sub = m.addItem(withTitle: "Режим работы", action: nil, keyEquivalent: ""); sub.submenu = modes
        m.addItem(.separator()); add(m, "Открыть папку данных…", #selector(openData)); add(m, "Открыть лог работы…", #selector(openLog)); add(m, "Перезапустить сервер", #selector(restart)); m.addItem(.separator())
        add(m, "Выйти из LUMA", #selector(quit), "q"); item.menu = m
    }
    @discardableResult func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String = "") -> NSMenuItem { let i = menu.addItem(withTitle: title, action: action, keyEquivalent: key); i.target = self; return i }
    func bridgePids() -> Set<pid_t> {
        let task = Process(); task.executableURL = URL(fileURLWithPath: "/bin/ps"); task.arguments = ["-axo", "pid=,command="]
        let pipe = Pipe(); task.standardOutput = pipe
        do { try task.run() } catch { return [] }
        let output = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""; task.waitUntilExit()
        let pattern = #"/LUMA\.app/Contents/Resources/program/bridge\.py(\s|$)"#
        return Set(output.components(separatedBy: .newlines).compactMap { line in
            guard line.range(of: pattern, options: .regularExpression) != nil,
                  let first = line.split(whereSeparator: { $0.isWhitespace }).first,
                  let pid = pid_t(first), pid > 1, pid != getpid() else { return nil }
            return pid
        })
    }
    func stopOrphanedBridges() {
        var targets = bridgePids()
        for pid in targets where bridgePids().contains(pid) { kill(pid, SIGTERM) }
        let deadline = Date().addingTimeInterval(5)
        while !targets.isEmpty && Date() < deadline {
            targets.formIntersection(bridgePids()); if !targets.isEmpty { Thread.sleep(forTimeInterval: 0.1) }
        }
        for pid in targets.intersection(bridgePids()) { kill(pid, SIGKILL) }
        let killDeadline = Date().addingTimeInterval(2)
        while !targets.intersection(bridgePids()).isEmpty && Date() < killDeadline { Thread.sleep(forTimeInterval: 0.1) }
    }
    func start() {
        stopping = false; generation += 1; let current = generation; readSettings(); status = "Запуск…"; menu()
        stopOrphanedBridges()
        if let size = (try? fm.attributesOfItem(atPath: log.path)[.size]) as? NSNumber, size.intValue > 2 * 1024 * 1024 { try? Data().write(to: log) }
        if !fm.fileExists(atPath: log.path) { fm.createFile(atPath: log.path, contents: nil) }
        do {
            let handle = try FileHandle(forWritingTo: log); handle.seekToEndOfFile()
            let p = Process(); p.executableURL = python; p.arguments = [program.appendingPathComponent("bridge.py").path, "--settings", settings.path]; p.currentDirectoryURL = program; p.environment = env; p.standardOutput = handle; p.standardError = handle
            p.terminationHandler = { [weak self] proc in DispatchQueue.main.async { guard let self = self, current == self.generation, !self.stopping else { return }; self.child = nil; if proc.terminationStatus == 3 { self.start() } else if proc.terminationStatus != 0 { self.failure() } else { self.status = "Остановлен"; self.menu() } } }
            try p.run(); child = p; handle.closeFile(); poll(current, 0)
        } catch { failure() }
    }
    func poll(_ current: Int, _ attempts: Int) {
        guard current == generation, child?.isRunning == true else { return }
        if attempts >= 100 { status = "Сервер не отвечает"; menu(); return }
        var request = URLRequest(url: url.appendingPathComponent("api/mode")); request.timeoutInterval = 0.2
        URLSession.shared.dataTask(with: request) { [weak self] body, response, _ in DispatchQueue.main.async {
            guard let self = self, current == self.generation, self.child?.isRunning == true else { return }
            let isLuma = (response as? HTTPURLResponse)?.statusCode == 200 && (body.flatMap { String(data: $0, encoding: .utf8) }?.contains("\"mode\"") == true)
            if isLuma {
                self.status = "Работает · :\(self.port)"; self.menu(); if !self.opened { self.opened = true; if ProcessInfo.processInfo.environment["LUMA_NO_BROWSER"] != "1" { self.openBrowser() } }
            } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.poll(current, attempts + 1) } }
        } }.resume()
    }
    func stop() {
        stopping = true; generation += 1
        guard let p = child, p.isRunning else { child = nil; return }
        p.terminate(); let until = Date().addingTimeInterval(3)
        while p.isRunning && Date() < until { Thread.sleep(forTimeInterval: 0.05) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL); p.waitUntilExit() }; child = nil
    }
    func failure() {
        status = "Ошибка запуска"; menu(); let a = NSAlert(); a.messageText = "Не удалось запустить сервер LUMA"; a.informativeText = "Проверьте, не занят ли порт \(port) другим приложением, или откройте лог работы."; a.addButton(withTitle: "Открыть лог"); a.addButton(withTitle: "Перезапустить"); a.addButton(withTitle: "Закрыть")
        switch a.runModal() { case .alertFirstButtonReturn: openLog(); case .alertSecondButtonReturn: restart(); default: break }
    }
    @objc func openBrowser() { NSWorkspace.shared.open(url) }
    @objc func copyAddress() { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(url.absoluteString, forType: .string) }
    @objc func openData() { NSWorkspace.shared.open(data) }
    @objc func openLog() { NSWorkspace.shared.open(log) }
    @objc func restart() { stop(); start() }
    @objc func quit() { NSApp.terminate(nil) }
    @objc func changeMode(_ sender: NSMenuItem) { guard let value = sender.representedObject as? String else { return }; if setting(["--set-mode", value, "--ensure-lan-bind"]) != nil { restart() } else { failure() } }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { openBrowser(); return false }
    func applicationWillTerminate(_ notification: Notification) { stop() }
}
let app = NSApplication.shared
let delegate = Launcher(); app.delegate = delegate; app.setActivationPolicy(.accessory); app.run()
