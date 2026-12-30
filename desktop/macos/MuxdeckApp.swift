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

    func script(controlWindow: Bool) -> String {
        let option = controlWindow ? ", nativeControls: true" : ""
        let value = pair.map { "{view: '\(isNavigator ? "navigation" : "sessions")', pair: '\($0.uuidString)'\(option)}" } ?? "null"
        return "window.muxdeckDesktopWindow = \(value); window.dispatchEvent(new Event('muxdeck-desktop-window'));"
    }
}

struct MuxdeckServer {
    static let localhost = MuxdeckServer("http://localhost:7683/")!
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

    private func workspacePage(_ page: URL) -> (parts: URLComponents, sessionPath: String?)? {
        // contains checks the standardized path. Keep the original escapes in the session name.
        guard contains(page), let parts = URLComponents(url: page, resolvingAgainstBaseURL: true)
        else { return nil }
        let path = parts.percentEncodedPath
        guard let route = path.range(of: #"/(session/[^/]+(/recents)?|panes/[^/]+)/?$"#,
                                     options: .regularExpression) else { return nil }
        // A root address can redirect to the installation's base path.
        let baseDepth = url.path.split(separator: "/").count
        guard baseDepth == 0 || path[..<route.lowerBound].split(separator: "/").count == baseDepth else { return nil }
        let segments = path[route].split(separator: "/")
        let sessionPath = segments[0] == "session" ? String(path[..<segments[1].endIndex]) : nil
        return (parts, sessionPath)
    }

    func isWorkspacePage(_ page: URL) -> Bool {
        guard let route = workspacePage(page) else { return false }
        return route.parts.queryItems?.contains(URLQueryItem(name: "ephemeral", value: "1")) != true
    }

    func forkURL(for page: URL, paired: Bool) -> URL? {
        guard let route = workspacePage(page) else { return nil }
        var parts = route.parts
        let items = parts.queryItems ?? []
        let ephemeral = URLQueryItem(name: "ephemeral", value: "1")
        if let path = route.sessionPath, paired || items.contains(ephemeral) {
            // A terminal-only window must never resume a workspace or join a sync group.
            parts.percentEncodedPath = path
            parts.queryItems = [ephemeral]
            parts.fragment = nil
            return parts.url
        }
        // Only saved pane layouts can be restored by opening their URL.
        if route.sessionPath == nil && !items.contains(where: { $0.name == "workspace" && $0.value?.isEmpty == false }) {
            return nil
        }
        guard items.contains(where: { $0.name == "fork-sync" }) else { return page }
        let independent = items.filter { $0.name != "fork-sync" }
        parts.queryItems = independent.isEmpty ? nil : independent
        return parts.url
    }

    private var defaultPort: Int { url.scheme == "https" ? 443 : 80 }
}

private struct NavigatorShortcut {
    static let standard = NavigatorShortcut(key: "n", modifiers: [.command, .option])!
    static let modifierMask: NSEvent.ModifierFlags = [.control, .option, .shift, .command]

    let key: String
    let modifiers: NSEvent.ModifierFlags

    init?(key: String, modifiers: NSEvent.ModifierFlags) {
        let normalized = key.lowercased()
        guard normalized.count == 1, let character = normalized.first, character.isASCII,
              character.isLetter || character.isNumber, modifiers.contains(.command) else { return nil }
        self.key = normalized
        self.modifiers = modifiers.intersection(Self.modifierMask)
    }

    var label: String {
        let symbols: [(NSEvent.ModifierFlags, String)] = [(.control, "⌃"), (.option, "⌥"), (.shift, "⇧"), (.command, "⌘")]
        return symbols.filter { modifiers.contains($0.0) }.map { $0.1 }.joined() + key.uppercased()
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private static let selectedServerKey = "selectedServerURL"
    private static let customServerKey = "customServerURL"
    private static let navigatorShortcutKey = "showNavigatorShortcut"
    private static let navigatorTextSizeKey = "navigatorTextSize"
    private static let controlWindowKey = "useControlWindow"
    private static let navigatorTextSizes = [80, 90, 100, 110, 125, 150]
    private let hostedServer: MuxdeckServer
    private let preferences: UserDefaults
    private var browsers: [BrowserWindow] = []
    private let windowThemeMenu = NSMenu(title: "Window Theme")
    private var showNavigatorItem: NSMenuItem?
    private var selectedServer: MuxdeckServer {
        preferences.string(forKey: Self.selectedServerKey).flatMap(MuxdeckServer.init) ?? hostedServer
    }
    private var currentBrowser: BrowserWindow? {
        guard let focusedWindow = NSApp.keyWindow ?? NSApp.mainWindow else { return nil }
        return browsers.first { $0.window === focusedWindow || $0.window.attachedSheet === focusedWindow }
    }
    private var currentNavigator: BrowserWindow? {
        guard let pair = currentBrowser?.presentation.pair else { return nil }
        return browsers.first { $0.presentation.isNavigator && $0.presentation.pair == pair }
    }
    private var currentFork: (source: BrowserWindow, url: URL)? {
        guard let current = currentBrowser, current.window.attachedSheet == nil else { return nil }
        let source: BrowserWindow
        if case .navigator(let pair) = current.presentation {
            // Capture what is on the display, even while the Navigator is switching tabs.
            guard let sessions = browsers.first(where: {
                $0.presentation.pair == pair && !$0.presentation.isNavigator
            }) else { return nil }
            source = sessions
        } else {
            source = current
        }
        guard !source.webView.isLoading, let page = source.webView.url,
              let url = source.server.forkURL(for: page, paired: source.presentation.pair != nil)
        else { return nil }
        return (source, url)
    }
    private var navigatorShortcut: NavigatorShortcut {
        guard let stored = preferences.dictionary(forKey: Self.navigatorShortcutKey),
              let key = stored["key"] as? String, let modifiers = stored["modifiers"] as? UInt,
              let shortcut = NavigatorShortcut(key: key, modifiers: NSEvent.ModifierFlags(rawValue: modifiers)),
              conflictingMenuItem(for: shortcut) == nil else { return .standard }
        return shortcut
    }
    var preferredNavigatorTextSize: Int {
        let size = preferences.integer(forKey: Self.navigatorTextSizeKey)
        return Self.navigatorTextSizes.contains(size) ? size : 100
    }
    var useControlWindow: Bool { preferences.bool(forKey: Self.controlWindowKey) }

    init(server: MuxdeckServer, preferences: UserDefaults = .standard) {
        hostedServer = server
        self.preferences = preferences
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
        server: MuxdeckServer,
        url: URL?,
        presentation: WorkspaceWindow = .combined,
        controlWindow: Bool = false,
        configuration: WKWebViewConfiguration? = nil,
        copying source: BrowserWindow? = nil
    ) -> BrowserWindow {
        let browser = BrowserWindow(server: server, presentation: presentation,
                                    controlWindow: controlWindow,
                                    configuration: configuration ?? WKWebViewConfiguration(), app: self)
        browsers.append(browser)
        if let source { browser.copyAppearance(from: source) }
        if let url { browser.loadPage(url) }
        browser.window.makeKeyAndOrderFront(nil)
        return browser
    }

    func closed(_ browser: BrowserWindow) {
        browsers.removeAll { $0 === browser }
        if let pair = browser.presentation.pair {
            let remaining = browsers.filter { $0.presentation.pair == pair }
            if remaining.count == 1 { remaining[0].setPresentation(.combined) }
        }
        refreshWindowThemeMenu()
    }

    @objc private func newWindow(_ sender: Any?) {
        let server = selectedServer
        openWindow(server: server, url: server.url)
    }

    @objc private func forkWindow(_ sender: Any?) {
        guard let fork = currentFork else { return }
        openWindow(server: fork.source.server, url: fork.url, copying: fork.source)
    }

    @objc private func openPreset(_ item: NSMenuItem) {
        guard let server = item.representedObject as? MuxdeckServer else { return }
        selectServer(server)
    }

    @objc private func openCustomServer(_ sender: Any?) {
        let prompt = NSAlert()
        prompt.messageText = "Open Custom Muxdeck Server"
        prompt.informativeText = "Enter the console URL, including its base path if it has one. This server will open in a new window and be used when you next launch Muxdeck."
        prompt.addButton(withTitle: "Open")
        prompt.addButton(withTitle: "Cancel")
        let field = NSTextField(string: preferences.string(forKey: Self.customServerKey)
                                ?? selectedServer.url.absoluteString)
        field.placeholderString = "https://your-server.example/mux/"
        field.frame.size = NSSize(width: 350, height: 24)
        prompt.accessoryView = field
        prompt.window.initialFirstResponder = field
        while prompt.runModal() == .alertFirstButtonReturn {
            if openCustomServer(address: field.stringValue) { return }
            prompt.informativeText = "Enter an HTTPS console URL or an HTTP URL on localhost. Include the console's base path when needed."
        }
    }

    func openCustomServer(address: String) -> Bool {
        guard let server = MuxdeckServer(address) else { return false }
        preferences.set(server.url.absoluteString, forKey: Self.customServerKey)
        selectServer(server)
        return true
    }

    private func selectServer(_ server: MuxdeckServer) {
        preferences.set(server.url.absoluteString, forKey: Self.selectedServerKey)
        openWindow(server: server, url: server.url)
    }

    private func windowsToMerge(into browser: BrowserWindow) -> [NSWindow] {
        guard browser.presentation.pair == nil, browser.window.attachedSheet == nil else { return [] }
        let currentTabs = browser.window.tabGroup?.windows ?? [browser.window]
        return browsers.filter {
            $0.presentation.pair == nil && $0.window.attachedSheet == nil && !currentTabs.contains($0.window)
        }.map(\.window)
    }

    @objc private func mergeAllWindows(_ sender: Any?) {
        guard let browser = currentBrowser, let group = browser.window.tabGroup else { return }
        let windows = windowsToMerge(into: browser)
        guard !windows.isEmpty else { return }
        for window in windows {
            if window.isMiniaturized { window.deminiaturize(nil) }
            group.addWindow(window)
        }
        group.selectedWindow = browser.window
    }

    @objc private func toggleSplit(_ sender: Any?) {
        guard let browser = currentBrowser else { return }
        if let pair = browser.presentation.pair {
            let members = browsers.filter { $0.presentation.pair == pair }
            members.first(where: { $0.presentation.isNavigator })?.window.close()
            members.first(where: { !$0.presentation.isNavigator })?.window.makeKeyAndOrderFront(nil)
            return
        }
        split(browser)
    }

    private func split(_ browser: BrowserWindow) {
        guard browser.presentation.pair == nil, browser.canSplit, let url = browser.webView.url else { return }
        if let tabGroup = browser.window.tabGroup, tabGroup.windows.count > 1 {
            tabGroup.removeWindow(browser.window)
            browser.window.makeKeyAndOrderFront(nil)
        }
        let pair = UUID()
        browser.setPresentation(.sessions(pair), controlWindow: useControlWindow)
        let navigator = openWindow(server: browser.server, url: url, presentation: .navigator(pair),
                                   controlWindow: useControlWindow)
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

    @objc private func toggleControlWindow(_ sender: Any?) {
        guard let browser = currentBrowser else { return }
        // The menu acts on the visible layout. A previous join or a server
        // fallback can leave the preference on with no Control Window open.
        setUseControlWindow(currentNavigator?.isControlWindow != true, opening: browser)
    }

    func setUseControlWindow(_ enabled: Bool, opening browser: BrowserWindow? = nil) {
        preferences.set(enabled, forKey: Self.controlWindowKey)
        for member in browsers where member.presentation.pair != nil {
            member.setPresentation(member.presentation, controlWindow: enabled)
            if enabled && member.isControlWindow && browser?.presentation.pair == member.presentation.pair {
                member.revealControlWindow()
            }
        }
        if enabled, let browser, browser.presentation.pair == nil {
            split(browser)
        }
    }

    func controlPeer(of browser: BrowserWindow) -> BrowserWindow? {
        guard browser.usingControls, let pair = browser.presentation.pair, browsers.contains(browser) else { return nil }
        return browsers.first {
            $0.usingControls && $0.presentation.pair == pair &&
                $0.presentation.isNavigator != browser.presentation.isNavigator && $0.server.url == browser.server.url
        }
    }

    @objc private func reload(_ sender: Any?) {
        guard let browser = currentBrowser else { return }
        if browser.webView.url == nil { browser.loadPage(browser.server.url) }
        else { browser.webView.reloadFromOrigin() }
    }

    @objc private func toggleNavigatorPin(_ item: NSMenuItem) {
        guard let navigator = currentNavigator else { return }
        let pin = navigator.window.level != .floating
        navigator.window.level = pin ? .floating : .normal
        item.state = pin ? .on : .off
    }

    @objc private func showNavigator(_ sender: Any?) {
        guard let window = currentNavigator?.window else { return }
        if window.isMiniaturized { window.deminiaturize(sender) }
        window.makeKeyAndOrderFront(sender)
    }

    @objc private func selectNavigatorTextSize(_ item: NSMenuItem) {
        guard let navigator = currentNavigator else { return }
        navigator.setNavigatorTextSize(item.tag)
        preferences.set(item.tag, forKey: Self.navigatorTextSizeKey)
    }

    private func conflictingMenuItem(for shortcut: NavigatorShortcut) -> NSMenuItem? {
        let items = NSApp.mainMenu?.items.compactMap(\.submenu).flatMap(\.items) ?? []
        return items.first { item in
            item !== showNavigatorItem && item.keyEquivalent.lowercased() == shortcut.key
                && item.keyEquivalentModifierMask.intersection(NavigatorShortcut.modifierMask) == shortcut.modifiers
        }
    }

    private func applyNavigatorShortcut(_ shortcut: NavigatorShortcut) {
        showNavigatorItem?.keyEquivalent = shortcut.key
        showNavigatorItem?.keyEquivalentModifierMask = shortcut.modifiers
    }

    @discardableResult
    func setNavigatorShortcut(key: String, modifiers: NSEvent.ModifierFlags) -> Bool {
        guard let shortcut = NavigatorShortcut(key: key, modifiers: modifiers),
              conflictingMenuItem(for: shortcut) == nil else { return false }
        let stored: [String: Any] = ["key": shortcut.key, "modifiers": shortcut.modifiers.rawValue]
        preferences.set(stored, forKey: Self.navigatorShortcutKey)
        applyNavigatorShortcut(shortcut)
        return true
    }

    @objc private func openSettings(_ sender: Any?) {
        let browser = currentBrowser
        let alert = NSAlert()
        alert.messageText = "Workspace Windows"
        alert.informativeText = "Show Session Controls and Staged Input with the Navigator. Turning this on opens the Control Window for the current workspace and enables it for future splits."
        let controlWindow = NSButton(checkboxWithTitle: "Use Control Window", target: nil, action: nil)
        controlWindow.state = useControlWindow ? .on : .off
        let hint = NSTextField(wrappingLabelWithString: "Show Navigator or Control Window shortcut\nPress Command with a letter or number. You can add other modifiers.")
        var shortcut = navigatorShortcut
        let value = NSTextField(wrappingLabelWithString: shortcut.label)
        let fields = NSStackView(views: [controlWindow, hint, value])
        fields.orientation = .vertical
        fields.alignment = .leading
        fields.spacing = 12
        fields.frame.size = NSSize(width: 320, height: 142)
        for field in [hint, value] { field.widthAnchor.constraint(equalToConstant: 320).isActive = true }
        alert.accessoryView = fields
        let save = alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        let monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard NSApp.modalWindow === alert.window, event.modifierFlags.contains(.command) else { return event }
            guard let key = event.characters(byApplyingModifiers: []),
                  let pressed = NavigatorShortcut(key: key, modifiers: event.modifierFlags) else {
                value.stringValue = "Use a letter or number with Command."
                save.isEnabled = false
                return nil
            }
            if let conflict = self.conflictingMenuItem(for: pressed) {
                value.stringValue = "\(pressed.label) is already assigned to \(conflict.title)."
                save.isEnabled = false
            } else {
                shortcut = pressed
                value.stringValue = pressed.label
                save.isEnabled = true
            }
            return nil
        }
        defer { if let monitor { NSEvent.removeMonitor(monitor) } }
        if alert.runModal() == .alertFirstButtonReturn {
            setNavigatorShortcut(key: shortcut.key, modifiers: shortcut.modifiers)
            if (controlWindow.state == .on) != useControlWindow {
                setUseControlWindow(controlWindow.state == .on, opening: browser)
            }
        }
    }

    @objc private func selectWindowTheme(_ item: NSMenuItem) {
        if let id = item.representedObject as? String { currentBrowser?.selectWindowTheme(id) }
    }

    func refreshWindowThemeMenu() {
        windowThemeMenu.removeAllItems()
        guard let theme = currentBrowser?.windowTheme else {
            let item = windowThemeMenu.addItem(withTitle: "Theme unavailable on this page", action: nil, keyEquivalent: "")
            item.isEnabled = false
            return
        }
        for choice in theme.choices {
            let item = windowThemeMenu.addItem(withTitle: choice.name, action: #selector(selectWindowTheme(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = choice.id
            item.state = choice.id == theme.selected ? .on : .off
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(forkWindow(_:)) { return currentFork != nil }
        if item.action == #selector(mergeAllWindows(_:)) {
            return currentBrowser.map { !windowsToMerge(into: $0).isEmpty } ?? false
        }
        if item.action == #selector(toggleSplit(_:)) {
            let paired = currentBrowser?.presentation.pair != nil
            item.title = paired ? "Join Workspace Windows" : "Split Workspace Across Windows"
            return paired || currentBrowser?.canSplit == true
        }
        if item.action == #selector(toggleNavigatorPin(_:)) {
            let navigator = currentNavigator
            item.title = navigator?.isControlWindow == true ? "Keep Control Window on Top" : "Keep Navigator on Top"
            item.state = navigator?.window.level == .floating ? .on : .off
            return navigator != nil
        }
        if item.action == #selector(showNavigator(_:)) {
            item.title = currentNavigator?.isControlWindow == true ? "Show Control Window" : "Show Navigator"
            return currentNavigator != nil
        }
        if item.action == #selector(toggleControlWindow(_:)) {
            item.state = currentNavigator?.isControlWindow == true ? .on : .off
            return currentNavigator != nil || currentBrowser?.canSplit == true
        }
        if item.action == #selector(selectNavigatorTextSize(_:)) {
            let navigator = currentNavigator
            item.state = navigator?.navigatorTextSize == item.tag ? .on : .off
            return navigator != nil
        }
        if item.action == #selector(openPreset(_:)), let server = item.representedObject as? MuxdeckServer {
            item.state = server.url == selectedServer.url ? .on : .off
        } else if item.action == #selector(openCustomServer(_:)) {
            let url = selectedServer.url
            item.state = url == hostedServer.url || url == MuxdeckServer.localhost.url ? .off : .on
        }
        return item.action != #selector(reload(_:)) || currentBrowser != nil
    }

    func installMenus() {
        // Keep new windows separate until the user chooses to group them.
        NSWindow.allowsAutomaticWindowTabbing = false
        let menuBar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            item.submenu = menu
            menuBar.addItem(item)
            return menu
        }
        @discardableResult
        func command(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String,
                     modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.target = self
            item.keyEquivalentModifierMask = modifiers
            return item
        }
        let app = menu("Muxdeck")
        app.addItem(withTitle: "About Muxdeck", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        command(app, "Settings…", #selector(openSettings(_:)), ",")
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
        refreshWindowThemeMenu()
        let navigatorTextSize = NSMenu(title: "Navigator Text Size")
        view.addItem(withTitle: navigatorTextSize.title, action: nil, keyEquivalent: "").submenu = navigatorTextSize
        for size in Self.navigatorTextSizes {
            command(navigatorTextSize, "\(size)%", #selector(selectNavigatorTextSize(_:)), "").tag = size
        }
        view.addItem(.separator())
        command(view, "Reload", #selector(reload(_:)), "r")
        view.addItem(withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "")
        let servers = menu("Server")
        command(servers, "LA (la.99818888.xyz)", #selector(openPreset(_:)), "1", modifiers: [.command, .option])
            .representedObject = hostedServer
        command(servers, "Localhost (port 7683)", #selector(openPreset(_:)), "2", modifiers: [.command, .option])
            .representedObject = MuxdeckServer.localhost
        servers.addItem(.separator())
        command(servers, "Custom Server…", #selector(openCustomServer(_:)), "l")
        let window = menu("Window")
        command(window, "Fork Window", #selector(forkWindow(_:)), "")
        command(window, "Split Workspace Across Windows", #selector(toggleSplit(_:)), "d", modifiers: [.command, .shift])
        command(window, "Use Control Window", #selector(toggleControlWindow(_:)), "")
        showNavigatorItem = command(window, "Show Navigator", #selector(showNavigator(_:)), "")
        command(window, "Keep Navigator on Top", #selector(toggleNavigatorPin(_:)), "")
        window.addItem(.separator())
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        command(window, "Merge All Windows", #selector(mergeAllWindows(_:)), "")
        window.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        NSApp.windowsMenu = window
        NSApp.mainMenu = menuBar
        applyNavigatorShortcut(navigatorShortcut)
    }
}

#if !MUXDECK_MAC_APP_TEST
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
