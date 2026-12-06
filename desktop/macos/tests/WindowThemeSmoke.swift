import AppKit

@main
struct WindowThemeSmoke {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let server = MuxdeckServer("http://127.0.0.1:57483/mux/")!
        let delegate = AppDelegate(server: server)
        delegate.installMenus()
        guard let view = app.mainMenu?.items.compactMap(\.submenu).first(where: { $0.title == "View" }),
              let menu = view.item(withTitle: "Window Theme")?.submenu else {
            fatalError("The View menu must contain Window Theme")
        }

        Task { @MainActor in
            app.activate(ignoringOtherApps: true)
            let pair = UUID()
            let session = delegate.openWindow(url: server.url, presentation: .sessions(pair))
            let navigator = delegate.openWindow(url: server.url, presentation: .navigator(pair))
            await waitFor("both WebKit windows to load") {
                session.windowTheme?.selected == "muxdeck" && navigator.windowTheme?.selected == "muxdeck"
            }
            navigator.window.makeKeyAndOrderFront(nil)
            await waitFor("the Navigator to take focus") { app.keyWindow === navigator.window }
            menu.update()
            guard let paper = menu.item(withTitle: "Paper"), let action = paper.action else {
                fatalError("The focused Navigator must offer the Paper theme")
            }
            precondition(paper.state == .off)
            precondition(app.sendAction(action, to: paper.target, from: paper))
            await waitFor("the Navigator to apply Paper") { navigator.windowTheme?.selected == "paper" }
            precondition(session.windowTheme?.selected == "muxdeck")
            menu.update()
            precondition(menu.item(withTitle: "Paper")?.state == .on)

            session.window.makeKeyAndOrderFront(nil)
            await waitFor("the session window to take focus") { app.keyWindow === session.window }
            menu.update()
            precondition(menu.item(withTitle: "Muxdeck dark")?.state == .on)
            precondition(menu.item(withTitle: "Paper")?.state == .off)
            navigator.window.close()
            precondition(session.presentation.pair == nil && session.windowTheme?.selected == "muxdeck")
            print("The Window Theme menu updates only the focused window and follows focus.")
            app.terminate(nil)
        }
        app.run()
    }

    @MainActor private static func waitFor(_ name: String, condition: () -> Bool) async {
        for _ in 0..<100 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
        fatalError("Timed out waiting for \(name)")
    }
}
