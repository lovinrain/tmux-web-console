import AppKit
import WebKit

enum WorkspaceWindow {
    case combined
    case navigator(UUID)
    case sessions(UUID)

    var pair: UUID? {
        switch self {
        case .combined: return nil
        case .navigator(let id), .sessions(let id): return id
        }
    }

    var isNavigator: Bool {
        if case .navigator = self { return true }
        return false
    }

    var script: String {
        let value = pair.map { "{view: '\(isNavigator ? "navigation" : "sessions")', pair: '\($0.uuidString)'}" } ?? "null"
        return "window.muxdeckDesktopWindow = \(value); window.dispatchEvent(new Event('muxdeck-desktop-window'));"
    }
}

struct MuxdeckServer {
    let url: URL

    init?(_ address: String) {
        guard var parts = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host))
        else { return nil }
        parts.scheme = scheme
        parts.host = host
        if !parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath += "/" }
        guard let url = parts.url?.standardized else { return nil }
        self.url = url
    }

    func contains(_ other: URL) -> Bool {
        guard other.scheme == url.scheme,
              other.host?.lowercased() == url.host?.lowercased(),
              (other.port ?? defaultPort) == (url.port ?? defaultPort),
              other.user == nil, other.password == nil
        else { return false }
        let prefix = url.standardized.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let path = other.standardized.path
        return prefix.isEmpty || path == "/" + prefix || path.hasPrefix("/" + prefix + "/")
    }

    private var defaultPort: Int { url.scheme == "https" ? 443 : 80 }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation, NSMenuDelegate {
    private let server: MuxdeckServer
    private var browsers: [BrowserWindow] = []
    private let windowThemeMenu = NSMenu(title: "Window Theme")
    private var currentBrowser: BrowserWindow? {
        guard let focusedWindow = NSApp.keyWindow ?? NSApp.mainWindow else { return nil }
        return browsers.first { $0.window === focusedWindow || $0.window.attachedSheet === focusedWindow }
    }

    init(server: MuxdeckServer) {
        self.server = server
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenus()
        NSApp.activate(ignoringOtherApps: true)
        newWindow(nil)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { newWindow(nil) }
        return true
    }

    @discardableResult
    func openWindow(
        url: URL?,
        presentation: WorkspaceWindow = .combined,
        configuration: WKWebViewConfiguration? = nil
    ) -> BrowserWindow {
        let browser = BrowserWindow(server: server, presentation: presentation,
                                    configuration: configuration ?? WKWebViewConfiguration(), app: self)
        browsers.append(browser)
        if let url { browser.webView.load(URLRequest(url: url)) }
        browser.window.makeKeyAndOrderFront(nil)
        return browser
    }

    func closed(_ browser: BrowserWindow) {
        browsers.removeAll { $0 === browser }
        if let pair = browser.presentation.pair,
           let companion = browsers.first(where: { $0.presentation.pair == pair }) {
            companion.setPresentation(.combined)
        }
    }

    @objc private func newWindow(_ sender: Any?) {
        openWindow(url: server.url)
    }

    @objc private func toggleSplit(_ sender: Any?) {
        guard let browser = currentBrowser else { return }
        if let pair = browser.presentation.pair {
            let members = browsers.filter { $0.presentation.pair == pair }
            members.first(where: { $0.presentation.isNavigator })?.window.close()
            members.first(where: { !$0.presentation.isNavigator })?.window.makeKeyAndOrderFront(nil)
            return
        }
        guard browser.canSplit, let url = browser.webView.url else { return }
        let pair = UUID()
        browser.setPresentation(.sessions(pair))
        let navigator = openWindow(url: url, presentation: .navigator(pair))
        if let screen = browser.window.screen,
           let other = NSScreen.screens.first(where: { $0 !== screen }) {
            let area = other.visibleFrame.insetBy(dx: 24, dy: 24)
            let size = navigator.window.frame.size
            navigator.window.setFrame(NSRect(
                x: area.minX, y: area.maxY - min(size.height, area.height),
                width: min(size.width, area.width), height: min(size.height, area.height)
            ), display: true)
        }
    }

    @objc private func reload(_ sender: Any?) {
        guard let browser = currentBrowser else { return }
        if browser.webView.url == nil { browser.webView.load(URLRequest(url: browser.server.url)) }
        else { browser.webView.reload() }
    }

    @objc private func selectWindowTheme(_ item: NSMenuItem) {
        if let id = item.representedObject as? String { currentBrowser?.selectWindowTheme(id) }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === windowThemeMenu else { return }
        windowThemeMenu.removeAllItems()
        guard let theme = currentBrowser?.windowTheme else {
            let item = menu.addItem(withTitle: "Theme unavailable on this page", action: nil, keyEquivalent: "")
            item.isEnabled = false
            return
        }
        for choice in theme.choices {
            let item = menu.addItem(withTitle: choice.name, action: #selector(selectWindowTheme(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = choice.id
            item.state = choice.id == theme.selected ? .on : .off
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(toggleSplit(_:)) {
            let paired = currentBrowser?.presentation.pair != nil
            item.title = paired ? "Join Workspace Windows" : "Split Workspace Across Windows"
            return paired || currentBrowser?.canSplit == true
        }
        return item.action != #selector(reload(_:)) || currentBrowser != nil
    }

    func installMenus() {
        let menuBar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            item.submenu = menu
            menuBar.addItem(item)
            return menu
        }
        func command(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String, shift: Bool = false) {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.target = self
            item.keyEquivalentModifierMask = shift ? [.command, .shift] : [.command]
        }
        let app = menu("Muxdeck")
        app.addItem(withTitle: "About Muxdeck", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit Muxdeck", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = menu("File")
        command(file, "New Window", #selector(newWindow(_:)), "n")
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = menu("Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let view = menu("View")
        let theme = view.addItem(withTitle: "Window Theme", action: nil, keyEquivalent: "")
        theme.submenu = windowThemeMenu
        windowThemeMenu.delegate = self
        command(view, "Reload", #selector(reload(_:)), "r")
        view.addItem(withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "")
        let window = menu("Window")
        command(window, "Split Workspace Across Windows", #selector(toggleSplit(_:)), "d", shift: true)
        window.addItem(.separator())
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        NSApp.windowsMenu = window
        NSApp.mainMenu = menuBar
    }
}

#if !MUXDECK_WINDOW_THEME_TEST
@main
struct MuxdeckApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        guard let address = Bundle.main.object(forInfoDictionaryKey: "MuxdeckServerURL") as? String,
              let server = MuxdeckServer(address) else {
            let alert = NSAlert()
            alert.messageText = "The Muxdeck app has an invalid server address."
            alert.runModal()
            return
        }
        let delegate = AppDelegate(server: server)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
#endif
