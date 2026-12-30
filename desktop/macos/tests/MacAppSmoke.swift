import AppKit
import WebKit

@main
struct MacAppSmoke {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let server = MuxdeckServer("http://127.0.0.1:57483/mux/")!
        checkForkURLs(server)
        let profile = "io.github.lovinrain.Muxdeck.MacAppSmoke.\(UUID().uuidString)"
        let preferences = UserDefaults(suiteName: profile)!
        preferences.set("tiles", forKey: "navigatorLayout")
        let delegate = AppDelegate(server: server, preferences: preferences)
        delegate.installMenus()
        guard let view = app.mainMenu?.items.compactMap(\.submenu).first(where: { $0.title == "View" }),
              let menu = view.item(withTitle: "Window Theme")?.submenu else {
            fatalError("The View menu must contain Window Theme")
        }

        Task { @MainActor in
            app.activate(ignoringOtherApps: true)
            let pair = UUID()
            let session = delegate.openWindow(server: server, url: URL(string: "?window=session", relativeTo: server.url)?.absoluteURL,
                                              presentation: .sessions(pair))
            await waitFor("the session window to report its theme") { session.windowTheme?.selected == "muxdeck" }
            let navigator = delegate.openWindow(server: server, url: URL(string: "?window=navigator", relativeTo: server.url)?.absoluteURL,
                                                presentation: .navigator(pair))
            await waitFor("the Navigator to report its theme") {
                navigator.windowTheme?.selected == "muxdeck"
            }
            navigator.window.makeKeyAndOrderFront(nil)
            await waitFor("the Navigator's menu to become active") {
                app.keyWindow === navigator.window && menu.item(withTitle: "Muxdeck dark")?.state == .on
            }
            guard let paper = menu.item(withTitle: "Paper"), let action = paper.action else {
                fatalError("The focused Navigator must offer the Paper theme")
            }
            precondition(paper.state == .off)
            precondition(app.sendAction(action, to: paper.target, from: paper))
            await waitFor("the Navigator to apply Paper") {
                navigator.windowTheme?.selected == "paper" && menu.item(withTitle: "Paper")?.state == .on
            }
            precondition(session.windowTheme?.selected == "muxdeck")

            session.window.makeKeyAndOrderFront(nil)
            await waitFor("the session window's menu to become active") {
                app.keyWindow === session.window && menu.item(withTitle: "Muxdeck dark")?.state == .on
            }
            precondition(menu.item(withTitle: "Paper")?.state == .off)
            await checkNavigatorAppearance(view: view, delegate: delegate, session: session, navigator: navigator)
            navigator.window.close()
            precondition(session.presentation.pair == nil && session.windowTheme?.selected == "muxdeck")
            print("The Window Theme menu updates only the focused window and follows focus.")
            await checkWindowMerging(app: app, delegate: delegate, existing: session)
            await checkNavigatorCommands(app: app, delegate: delegate, server: server)
            await checkControlWindow(app: app, delegate: delegate, preferences: preferences, server: server)
            await checkServers(app: app, delegate: delegate, preferences: preferences, existing: session)
            preferences.removePersistentDomain(forName: profile)
            app.terminate(nil)
        }
        app.run()
    }

    private static func checkForkURLs(_ server: MuxdeckServer) {
        func check(_ host: MuxdeckServer, _ address: String, paired: Bool, expected: String?) {
            guard let page = URL(string: address) else { fatalError("Invalid test URL \(address)") }
            let result = host.forkURL(for: page, paired: paired)?.absoluteString
            guard result == expected else {
                fatalError("Forking \(address) returned \(result ?? "nil"), expected \(expected ?? "nil")")
            }
        }
        let root = MuxdeckServer.localhost
        let session = root.url.absoluteString + "mux/session/task%2Fone%20%23%3F"
        let terminal = session + "?ephemeral=1"
        check(root, session + "/recents/?workspace=x&fork-sync=group#tabs", paired: true, expected: terminal)
        check(root, terminal, paired: false, expected: terminal)
        let base = server.url.absoluteString
        let tabs = base + "session/recents?tab=a&tab=recents#context"
        check(server, tabs, paired: false, expected: tabs)
        check(server, tabs, paired: true, expected: base + "session/recents?ephemeral=1")
        let layout = base + "panes/board?workspace=saved"
        check(server, layout + "&fork-sync=group", paired: true, expected: layout)
        for page in [base, base + "login", base + "sessions/new", base + "panes/unsaved",
                     "http://127.0.0.1:57483/other/session/x", "https://example.org/mux/session/x"] {
            check(server, page, paired: false, expected: nil)
        }
    }

    @MainActor private static func checkWindowMerging(app: NSApplication, delegate: AppDelegate,
                                                      existing: BrowserWindow) async {
        guard let windowMenu = app.windowsMenu, let merge = windowMenu.item(withTitle: "Merge All Windows"),
              let mergeAction = merge.action else {
            fatalError("The Window menu must contain Merge All Windows")
        }
        let server = existing.server
        let pair = UUID()
        let sessions = delegate.openWindow(server: server, url: nil, presentation: .sessions(pair))
        let navigator = delegate.openWindow(server: server, url: nil, presentation: .navigator(pair))
        existing.window.makeKeyAndOrderFront(nil)
        await waitFor("the only regular window to become key") { app.keyWindow === existing.window }
        windowMenu.update()
        precondition(!merge.isEnabled, "Split windows must not make a regular window eligible to merge")

        let other = delegate.openWindow(server: server, url: nil)
        other.window.miniaturize(nil)
        await waitFor("a regular window to minimize before merging") { other.window.isMiniaturized }
        let url = URL(string: "session/example/", relativeTo: server.url)!.absoluteURL
        let workspace = delegate.openWindow(server: server, url: url)
        await waitFor("the workspace tab to finish loading") {
            app.keyWindow === workspace.window && workspace.canSplit
        }
        precondition([existing, other, workspace].allSatisfy { ($0.window.tabbedWindows?.count ?? 1) == 1 },
                     "New windows must begin separately")
        _ = try? await workspace.webView.evaluateJavaScript("window.muxdeckSmokeTabMarker = true")
        windowMenu.update()
        precondition(merge.isEnabled && app.sendAction(mergeAction, to: merge.target, from: merge),
                     "The Window menu must enable merging multiple regular windows")
        await waitFor("the three regular windows to share a tab group") {
            workspace.window.tabGroup?.windows.count == 3
                && existing.window.tabGroup === workspace.window.tabGroup
                && other.window.tabGroup === workspace.window.tabGroup
        }
        precondition([sessions, navigator].allSatisfy {
            $0.window.isVisible && ($0.window.tabbedWindows?.count ?? 1) == 1
        }, "Paired windows must stay visible and separate")

        workspace.window.makeKeyAndOrderFront(nil)
        await waitFor("the merged workspace tab to become key") { app.keyWindow === workspace.window }
        windowMenu.update()
        precondition(!merge.isEnabled, "Already grouped tabs must not count as separate windows")
        guard let split = windowMenu.item(withTitle: "Split Workspace Across Windows"),
              let splitAction = split.action else {
            fatalError("The Window menu must still offer to split a tabbed workspace")
        }
        let windowsBeforeSplit = Set(app.windows)
        precondition(app.sendAction(splitAction, to: split.target, from: split))
        await waitFor("the workspace to leave its tab group and open a Navigator") {
            workspace.presentation.pair != nil && workspace.window.isVisible && app.windows.contains {
                !windowsBeforeSplit.contains($0) && $0.isVisible && ($0.contentView as? WKWebView)?.url == url
            }
        }
        precondition((workspace.window.tabbedWindows?.count ?? 1) == 1
                     && existing.window.tabGroup?.windows.count == 2
                     && existing.window.tabGroup === other.window.tabGroup)
        let marker = try? await workspace.webView.evaluateJavaScript("window.muxdeckSmokeTabMarker")
        precondition(marker as? Bool == true, "Merging and splitting must keep the original web view loaded")

        workspace.window.makeKeyAndOrderFront(nil)
        await waitFor("the split workspace to become key") { app.keyWindow === workspace.window }
        precondition(delegate.validateMenuItem(split) && split.title == "Join Workspace Windows")
        precondition(app.sendAction(splitAction, to: split.target, from: split))
        await waitFor("the joined workspace to regain focus") {
            workspace.presentation.pair == nil && app.keyWindow === workspace.window
        }
        windowMenu.update()
        precondition(merge.isEnabled && app.sendAction(mergeAction, to: merge.target, from: merge),
                     "Joining a split must restore its ability to merge")
        await waitFor("the joined workspace to return to its former tab group") {
            workspace.window.tabGroup?.windows.count == 3 && workspace.window.tabGroup === existing.window.tabGroup
        }

        workspace.window.close()
        other.window.close()
        navigator.window.close()
        sessions.window.close()
        print("Merge All Windows groups regular windows and preserves the split and join workflow.")
    }

    @MainActor private static func checkNavigatorAppearance(view: NSMenu, delegate: AppDelegate,
                                                            session: BrowserWindow, navigator: BrowserWindow) async {
        precondition(view.item(withTitle: "Navigator Layout") == nil)
        let usesTree = try? await navigator.webView.evaluateJavaScript(
            "window.muxdeckDesktopWindow?.view === 'navigation' && !('layout' in window.muxdeckDesktopWindow)"
        )
        precondition(usesTree as? Bool == true, "The Navigator must ignore the old Tiles preference")
        guard let sizes = view.item(withTitle: "Navigator Text Size")?.submenu,
              let actual = sizes.item(withTitle: "100%"), let larger = sizes.item(withTitle: "125%") else {
            fatalError("The View menu must offer text size for the Navigator")
        }
        precondition(delegate.validateMenuItem(actual) && actual.state == .on)

        precondition(NSApp.sendAction(larger.action!, to: larger.target, from: larger))
        precondition(delegate.validateMenuItem(larger) && larger.state == .on)
        precondition(navigator.webView.pageZoom == 1.25 && session.webView.pageZoom == 1)
        print("The Navigator ignores the old Tiles preference and scales independently of its paired session.")
    }

    @MainActor private static func checkNavigatorCommands(app: NSApplication, delegate: AppDelegate,
                                                          server: MuxdeckServer) async {
        guard let windowMenu = app.windowsMenu, let show = windowMenu.item(withTitle: "Show Navigator"),
              let pin = windowMenu.item(withTitle: "Keep Navigator on Top"), let action = pin.action,
              let settings = app.mainMenu?.item(withTitle: "Muxdeck")?.submenu?.item(withTitle: "Settings…") else {
            fatalError("The Mac menu bar must expose the Navigator commands and Settings")
        }
        precondition(settings.keyEquivalent == "," && settings.keyEquivalentModifierMask == .command)
        precondition(show.keyEquivalent == "n" && show.keyEquivalentModifierMask == [.command, .option])
        precondition(!delegate.validateMenuItem(show))
        precondition(!delegate.validateMenuItem(pin) && pin.state == .off)

        let pair = UUID()
        let session = delegate.openWindow(server: server, url: nil, presentation: .sessions(pair))
        let navigator = delegate.openWindow(server: server, url: nil, presentation: .navigator(pair))
        precondition(navigator.webView.pageZoom == 1.25)
        precondition(session.webView.pageZoom == 1)
        session.window.makeKeyAndOrderFront(nil)
        await waitFor("the paired session window to become key") { app.keyWindow === session.window }
        precondition(delegate.validateMenuItem(show))
        let modifiers: NSEvent.ModifierFlags = [.command, .control]
        precondition(delegate.setNavigatorShortcut(key: "j", modifiers: modifiers))
        precondition(!delegate.setNavigatorShortcut(key: "n", modifiers: .command))
        precondition(show.keyEquivalent == "j" && show.keyEquivalentModifierMask == modifiers)
        navigator.window.miniaturize(nil)
        await waitFor("the Navigator to minimize") { navigator.window.isMiniaturized }
        guard let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers,
                                          timestamp: ProcessInfo.processInfo.systemUptime,
                                          windowNumber: session.window.windowNumber, context: nil,
                                          characters: "j", charactersIgnoringModifiers: "j", isARepeat: false, keyCode: 38) else {
            fatalError("Unable to create a key event for the Navigator shortcut")
        }
        precondition(app.mainMenu?.performKeyEquivalent(with: event) == true)
        await waitFor("the shortcut to restore and focus the Navigator") {
            app.keyWindow === navigator.window && navigator.window.isVisible && !navigator.window.isMiniaturized
        }
        print("The custom Show Navigator shortcut restores the Navigator and makes it key.")

        session.window.makeKeyAndOrderFront(nil)
        await waitFor("the session window to regain focus") { app.keyWindow === session.window }
        precondition(delegate.validateMenuItem(pin) && pin.state == .off && navigator.window.level == .normal)
        precondition(app.sendAction(action, to: pin.target, from: pin))
        precondition(navigator.window.level == .floating && !navigator.window.hidesOnDeactivate)
        precondition(session.window.level == .normal && app.keyWindow === session.window)
        precondition(delegate.validateMenuItem(pin) && pin.state == .on)

        navigator.window.makeKeyAndOrderFront(nil)
        await waitFor("the pinned Navigator to become key") { app.keyWindow === navigator.window }
        precondition(delegate.validateMenuItem(pin) && pin.state == .on)
        precondition(app.sendAction(action, to: pin.target, from: pin))
        precondition(navigator.window.level == .normal && pin.state == .off)

        precondition(app.sendAction(action, to: pin.target, from: pin))
        session.window.close()
        precondition(navigator.presentation.pair == nil && navigator.window.level == .normal && navigator.webView.pageZoom == 1)
        precondition(!delegate.validateMenuItem(show))
        precondition(!delegate.validateMenuItem(pin) && pin.state == .off)
        navigator.window.close()
        print("The Navigator pin follows the active split and clears when the Navigator becomes a combined window.")
    }

    @MainActor private static func forkWindow(from source: NSWindow, using item: NSMenuItem) async -> WKWebView {
        source.makeKeyAndOrderFront(nil)
        await waitFor("the window to fork to become key") { NSApp.keyWindow === source }
        item.menu?.update()
        let existing = Set(NSApp.windows)
        precondition(item.isEnabled && NSApp.sendAction(item.action!, to: item.target, from: item))
        await waitFor("a new independent Mac window") {
            guard let window = NSApp.keyWindow else { return false }
            return !existing.contains(window) && window.contentView is WKWebView
        }
        return NSApp.keyWindow!.contentView as! WKWebView
    }

    @MainActor private static func checkControlWindow(app: NSApplication, delegate: AppDelegate,
                                                     preferences: UserDefaults, server: MuxdeckServer) async {
        app.windowsMenu?.update()
        guard let menu = app.windowsMenu, let option = menu.item(withTitle: "Use Control Window"),
              let fork = menu.item(withTitle: "Fork Window"),
              let split = menu.item(withTitle: "Split Workspace Across Windows") else {
            fatalError("Missing workspace split or Control Window option")
        }
        precondition(!delegate.useControlWindow)
        let live = MuxdeckServer("http://127.0.0.1:57484/mux/")!
        let earlier = delegate.openWindow(server: live, url: live.url)
        await waitFor("the pre-upgrade dashboard to populate WebKit's cache") {
            earlier.windowTheme != nil && !earlier.webView.isLoading
        }
        precondition(earlier.windowTheme?.nativeControls != true)
        precondition(!delegate.validateMenuItem(fork), "The dashboard has no session to fork")

        // Open the exact same URL in the same persistent WebKit profile.
        let session = delegate.openWindow(server: live, url: live.url)
        await waitForPage(session.webView, "the current dashboard despite a cached older page", """
            !!document.querySelector('.saved-workspace-open')
            """)
        _ = try? await session.webView.evaluateJavaScript("document.querySelector('.saved-workspace-open').click()")
        await waitForPage(session.webView, "the inline composer", """
            typeof window.muxdeckNativeWindow.sendControl === 'function' &&
            document.title.includes('Saved workspace') &&
            document.querySelector('.console-header h1')?.textContent === 'native' &&
            !!document.querySelector('.staged-composer textarea') && !!document.querySelector('.connection-badge.live')
            """)
        // The preceding test closes a pinned window. Select the workspace
        // after its first render so AppKit has finished restoring focus.
        session.window.makeKeyAndOrderFront(nil)
        await waitFor("the rendered workspace to become key") { app.keyWindow === session.window }
        await waitFor("the frontend to report native controls") { session.windowTheme?.nativeControls == true }
        await waitFor("the workspace navigation to finish") { !session.webView.isLoading }
        precondition(session.canSplit, "A loaded saved session must be splittable")
        let draft = """
            window.open = () => null;
            const editor = document.querySelector('.staged-composer textarea');
            editor.value = 'Keep my draft';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            """
        _ = try? await session.webView.evaluateJavaScript(draft)
        precondition(delegate.validateMenuItem(option) && option.state == .off)

        // Start from an ordinary split, just as a previous Navigator user would.
        precondition(app.sendAction(split.action!, to: split.target, from: split))
        await waitFor("the ordinary Navigator to open") {
            app.keyWindow?.title == "Navigator — Saved workspace"
        }
        guard let companion = app.keyWindow, let view = companion.contentView as? WKWebView else {
            fatalError("The Navigator must contain a web view")
        }
        await waitForPage(view, "the original Navigator layout", """
            !!document.querySelector('.desktop-workspace-navigation') &&
            !document.querySelector('.desktop-control-panel') &&
            window.opener === null
            """)
        let controlVisible = """
            !!document.querySelector('.desktop-control-panel[data-ready] .console-header')?.offsetHeight &&
            !!document.querySelector('.connection-badge.live') &&
            document.querySelector('.staged-composer textarea')?.value === 'Keep my draft' &&
            !!document.querySelector('.staged-composer textarea')?.offsetHeight &&
            window.opener === null && !document.querySelector('.terminal-view')
            """
        precondition(app.sendAction(option.action!, to: option.target, from: option))
        await waitForPage(view, "the Navigator menu to move the controls and draft in place", controlVisible)
        await waitForPage(session.webView, "the original terminal without the inline controls", """
            !!document.querySelector('.terminal-view') && !document.querySelector('.console-header') &&
            !document.querySelector('.staged-composer textarea')?.offsetHeight
            """)
        precondition(app.keyWindow === companion && companion.title.hasPrefix("Control Window — "))
        precondition(companion.contentMinSize.width / view.pageZoom > 640)
        precondition(delegate.validateMenuItem(option) && option.state == .on)
        precondition(AppDelegate(server: server, preferences: preferences).useControlWindow)
        menu.update()
        precondition(menu.item(withTitle: "Show Control Window")?.isEnabled == true)
        precondition(menu.item(withTitle: "Keep Control Window on Top")?.isEnabled == true)

        let originalPair = session.presentation.pair
        session.selectWindowTheme("paper")
        await waitFor("the session window's own palette") { session.windowTheme?.selected == "paper" }
        let held = await forkWindow(from: session.window, using: fork)
        let heldSession = """
            location.pathname === '/mux/session/native' && location.search === '?ephemeral=1' &&
            window.opener === null && window.muxdeckDesktopWindow === null &&
            document.documentElement.dataset.palette === 'paper' &&
            !!document.querySelector('[data-ephemeral="true"] .connection-badge.live')
            """
        await waitForPage(held, "the unpaired live session with the source palette", heldSession)
        companion.makeKeyAndOrderFront(nil)
        await waitFor("the Control Window to regain focus") { app.keyWindow === companion }

        // Two independent WKWebViews must agree on the selection before the
        // new editor appears. Changing that draft must reach only its owner.
        _ = try? await view.evaluateJavaScript("""
            document.querySelector('[data-workspace-session-name="second"] [role="tab"]').click()
            """)
        await waitForPage(view, "the second session's own editor", """
            document.querySelector('.desktop-control-panel[data-ready] .console-header h1')?.textContent === 'second' &&
            document.querySelector('.staged-composer textarea')?.value === ''
            """)
        _ = try? await view.evaluateJavaScript("""
            const secondEditor = document.querySelector('.staged-composer textarea');
            secondEditor.value = 'Only in the second session';
            secondEditor.dispatchEvent(new Event('input', { bubbles: true }));
            """)
        await waitForPage(session.webView, "the paired terminal to follow the second tab and draft", """
            location.pathname.endsWith('/session/second') && !!document.querySelector('.terminal-view') &&
            !document.querySelector('.console-header') &&
            document.querySelector('.staged-composer textarea')?.value === 'Only in the second session'
            """)
        await waitForPage(held, "the fork to stay on the first session", heldSession)
        let copy = await forkWindow(from: held.window!, using: fork)
        held.window?.close()
        await waitForPage(copy, "the independent copy of a temporary window", heldSession)
        copy.window?.close()
        let fromControls = await forkWindow(from: companion, using: fork)
        await waitForPage(fromControls, "the new session selected from the Control Window", """
            location.pathname === '/mux/session/second' && location.search === '?ephemeral=1' &&
            window.muxdeckDesktopWindow === null && !!document.querySelector('.connection-badge.live')
            """)
        fromControls.window?.close()
        precondition(session.presentation.pair == originalPair && session.usingControls)
        companion.makeKeyAndOrderFront(nil)
        await waitFor("the original pair after closing forks") { app.keyWindow === companion }
        print("Fork Window preserves the display, follows no later selections and copies temporary windows.")
        _ = try? await view.evaluateJavaScript("""
            document.querySelector('[data-workspace-session-name="native"] [role="tab"]').click()
            """)
        await waitForPage(view, "the first session's original draft", controlVisible)

        precondition(app.sendAction(option.action!, to: option.target, from: option))
        await waitForPage(session.webView, "the draft to return when the option is off", """
            !!document.querySelector('.console-header')?.offsetHeight &&
            document.querySelector('.staged-composer textarea')?.value === 'Keep my draft'
            """)
        precondition(!delegate.useControlWindow && companion.title.hasPrefix("Navigator — "))
        precondition(companion.contentMinSize.width == 360)
        companion.miniaturize(nil)
        await waitFor("the Navigator to minimize") { companion.isMiniaturized }
        session.window.makeKeyAndOrderFront(nil)
        await waitFor("the sessions window to regain focus") { app.keyWindow === session.window }
        precondition(app.sendAction(option.action!, to: option.target, from: option))
        await waitFor("the Control Window to come forward") {
            app.keyWindow === companion && !companion.isMiniaturized
        }
        await waitForPage(view, "the active session controls after restoring", controlVisible)
        companion.close()
        session.window.makeKeyAndOrderFront(nil)
        await waitFor("a combined workspace after closing the Control Window") {
            session.presentation.pair == nil && app.keyWindow === session.window
        }

        // Even if Settings still defaults to on, the combined window has no
        // Control Window. One click must open it immediately.
        precondition(delegate.useControlWindow && delegate.validateMenuItem(option) && option.state == .off)
        precondition(app.sendAction(option.action!, to: option.target, from: option))
        await waitFor("the menu to split a combined workspace directly") {
            app.keyWindow?.title == "Control Window — Saved workspace"
        }
        guard let opened = app.keyWindow?.contentView as? WKWebView else { fatalError("Missing Control Window") }
        await waitForPage(opened, "the controls and draft in the new window", controlVisible)
        opened.window?.close()
        precondition(session.presentation.pair == nil)
        session.window.close()

        // A dashboard kept open during the upgrade navigates to the session
        // in place. It cannot answer the new companion's control requests.
        _ = try? await earlier.webView.evaluateJavaScript("""
            history.pushState(null, '', '/mux/session/native?workspace=paired')
            """)
        earlier.window.makeKeyAndOrderFront(nil)
        await waitFor("the older dashboard's session to become active") {
            earlier.canSplit && app.keyWindow === earlier.window
        }
        precondition(earlier.windowTheme?.nativeControls != true)
        precondition(app.sendAction(option.action!, to: option.target, from: option))
        await waitFor("the out-of-date session page to refresh automatically") {
            earlier.windowTheme?.nativeControls == true && earlier.webView.url?.lastPathComponent == "native"
        }
        guard let recovered = app.keyWindow?.contentView as? WKWebView, recovered !== earlier.webView else {
            fatalError("Automatic refresh must keep the Control Window open")
        }
        await waitForPage(recovered, "live controls and original draft after the automatic refresh", controlVisible)
        recovered.window?.close()
        earlier.window.close()
        print("The cached dashboard, in-place upgrade and restored live tmux controls passed.")

        let legacyURL = URL(string: "session/example/?legacy", relativeTo: server.url)!.absoluteURL
        let legacy = delegate.openWindow(server: server, url: legacyURL)
        await waitFor("the older server fixture") {
            legacy.canSplit && legacy.windowTheme != nil && app.keyWindow === legacy.window
        }
        precondition(app.sendAction(split.action!, to: split.target, from: split))
        await waitFor("a normal Navigator on an older frontend") {
            app.keyWindow?.title == "Navigator — Muxdeck smoke test"
        }
        precondition(app.keyWindow?.subtitle.contains("supports Navigator only") == true)
        precondition(delegate.validateMenuItem(option) && option.state == .off)
        app.keyWindow?.close()
        precondition(legacy.presentation.pair == nil)
        legacy.window.close()
        delegate.setUseControlWindow(false)
        print("The saved workspace uses native Control Window actions without an opener, even with popups blocked.")
    }

    @MainActor private static func checkServers(app: NSApplication, delegate: AppDelegate,
                                                preferences: UserDefaults, existing: BrowserWindow) async {
        guard let servers = app.mainMenu?.item(withTitle: "Server")?.submenu,
              let hosted = servers.item(withTitle: "LA (la.99818888.xyz)"),
              let local = servers.item(withTitle: "Localhost (port 7683)"),
              let custom = servers.item(withTitle: "Custom Server…") else {
            fatalError("The Server menu must offer LA, localhost, and a custom address")
        }
        precondition(hosted.keyEquivalent == "1" && local.keyEquivalent == "2" && custom.keyEquivalent == "l")
        precondition(hosted.keyEquivalentModifierMask == [.command, .option]
                     && local.keyEquivalentModifierMask == [.command, .option]
                     && custom.keyEquivalentModifierMask == .command)
        precondition(delegate.validateMenuItem(hosted) && hosted.state == .on)
        precondition(delegate.validateMenuItem(local) && local.state == .off)

        let existingURL = existing.webView.url
        precondition(app.sendAction(local.action!, to: local.target, from: local))
        let redirected = URL(string: "http://localhost:7683/mux/session/example/")!
        await waitFor("the localhost preset to follow its base path redirect") {
            (app.keyWindow?.contentView as? WKWebView)?.url == redirected
        }
        precondition(MuxdeckServer.localhost.isWorkspacePage(redirected))
        precondition(!MuxdeckServer.localhost.isWorkspacePage(URL(string: redirected.absoluteString + "?ephemeral=1")!))
        precondition(existing.window.isVisible && existing.webView.url == existingURL)
        precondition(delegate.validateMenuItem(local) && local.state == .on)

        precondition(!delegate.openCustomServer(address: "file:///tmp/muxdeck/"))
        precondition(!delegate.openCustomServer(address: "https://name:password@example.test/mux/"))
        precondition(delegate.validateMenuItem(local) && local.state == .on)
        precondition(delegate.openCustomServer(address: "  http://localhost:57483/mux  "))
        let customURL = "http://localhost:57483/mux/"
        await waitFor("the custom server window") { app.keyWindow?.subtitle == customURL }
        precondition(delegate.validateMenuItem(custom) && custom.state == .on)

        let reopened = AppDelegate(server: existing.server, preferences: preferences)
        reopened.installMenus()
        let showNavigator = app.windowsMenu?.item(withTitle: "Show Navigator")
        precondition(showNavigator?.keyEquivalent == "j" && showNavigator?.keyEquivalentModifierMask == [.command, .control])
        let file = app.mainMenu?.item(withTitle: "File")?.submenu
        let newWindow = file?.item(withTitle: "New Window")
        guard let newWindow, let action = newWindow.action else { fatalError("Missing New Window command") }
        let customWindow = app.keyWindow
        precondition(app.sendAction(action, to: newWindow.target, from: newWindow))
        await waitFor("a new window using the remembered custom address") {
            app.keyWindow !== customWindow && app.keyWindow?.subtitle == customURL
        }
        print("The Server shortcuts open separate windows and the custom address is remembered.")
    }

    @MainActor private static func waitForPage(_ view: WKWebView, _ name: String, _ script: String) async {
        for _ in 0..<150 {
            let value = try? await view.evaluateJavaScript(script)
            if value as? Bool == true { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
        fatalError("Timed out waiting for \(name)")
    }

    @MainActor private static func waitFor(_ name: String, condition: () -> Bool) async {
        for _ in 0..<200 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
        fatalError("Timed out waiting for \(name)")
    }
}
