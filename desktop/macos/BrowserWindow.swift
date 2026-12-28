import AppKit
import WebKit

struct WindowTheme: Decodable {
    struct Choice: Decodable {
        let id: String
        let name: String
    }

    let selected: String
    let choices: [Choice]
}

// WKUserContentController retains its handler. Keep the reference back to the window weak.
@MainActor
private final class WindowThemeMessageHandler: NSObject, WKScriptMessageHandler {
    weak var browser: BrowserWindow?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        browser?.receiveWindowTheme(message)
    }
}

@MainActor
final class BrowserWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private static let workspaceSize = NSSize(width: 1180, height: 820)
    let server: MuxdeckServer
    let window: NSWindow
    let webView: WKWebView
    private(set) var presentation: WorkspaceWindow
    private(set) var isControlWindow = false
    let hasSessionOpener: Bool
    private var openingNavigatorPair: UUID?
    private(set) var windowTheme: WindowTheme?
    private let windowID = UUID()
    private weak var app: AppDelegate?
    private var titleObservation: NSKeyValueObservation?

    init(server: MuxdeckServer, presentation: WorkspaceWindow, controlWindow: Bool,
         configuration providedConfiguration: WKWebViewConfiguration?, app: AppDelegate) {
        let configuration = providedConfiguration ?? WKWebViewConfiguration()
        self.server = server
        self.presentation = presentation
        self.hasSessionOpener = presentation.isNavigator && providedConfiguration != nil
        self.app = app
        // A popup gets its own scripts while sharing the opener's website data store.
        configuration.userContentController = WKUserContentController()
        let size = presentation.isNavigator && !controlWindow
            ? NSSize(width: 680, height: 720) : Self.workspaceSize
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        window.isReleasedWhenClosed = false
        window.collectionBehavior = .fullScreenPrimary
        window.contentView = webView
        window.initialFirstResponder = webView
        window.delegate = self
        window.center()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        if presentation.isNavigator { setNavigatorTextSize(app.preferredNavigatorTextSize) }
        titleObservation = webView.observe(\.title, options: [.new]) { [weak self] _, _ in
            Task { @MainActor in self?.updateTitle() }
        }
        let handler = WindowThemeMessageHandler()
        handler.browser = self
        webView.configuration.userContentController.add(handler, name: "muxdeckWindowTheme")
        setPresentation(presentation, controlWindow: controlWindow)
    }

    var canSplit: Bool {
        guard let url = webView.url, !webView.isLoading else { return false }
        return server.isWorkspacePage(url)
    }

    func setPresentation(_ presentation: WorkspaceWindow, controlWindow: Bool = false) {
        if self.presentation.isNavigator && !presentation.isNavigator {
            window.level = .normal
            setNavigatorTextSize(100)
        }
        self.presentation = presentation
        isControlWindow = presentation.isNavigator && controlWindow
        window.subtitle = server.url.absoluteString
        updateMinimumSize()
        if presentation.pair != openingNavigatorPair { openingNavigatorPair = nil }
        window.tabbingIdentifier = presentation.pair == nil ? "Muxdeck" : windowID.uuidString
        window.tabbingMode = presentation.pair == nil ? .automatic : .disallowed
        let script = presentation.script(controlWindow: controlWindow)
        let nativeWindow = """
        window.muxdeckNativeWindow = {
            id: '\(windowID.uuidString)',
            reportTheme: (state) => window.webkit.messageHandlers.muxdeckWindowTheme.postMessage(state)
        };
        """
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(source: nativeWindow + "\n" + script,
                                              injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView.evaluateJavaScript(script, completionHandler: nil)
        updateTitle()
    }

    // Establish the opener while splitting, even in the default Navigator
    // layout. A later toggle can then move the controls without opening a
    // popup from a background window or discarding the user's Navigator.
    func openPairedNavigator(pair: UUID) {
        guard openingNavigatorPair == nil else { return }
        guard let url = webView.url, server.isWorkspacePage(url) else {
            app?.openNavigator(for: self, pair: pair)
            return
        }
        openingNavigatorPair = pair
        webView.evaluateJavaScript("""
            window.muxdeckNativeWindow?.supportsControlWindow === true &&
                window.muxdeckDesktopWindow?.pair === '\(pair.uuidString)' &&
                window.open(window.location.href, '_blank') !== null
            """) { [weak self] _, _ in
            guard let self, self.openingNavigatorPair == pair else { return }
            // Older frontends and blocked popups keep the original split.
            self.openingNavigatorPair = nil
            self.app?.openNavigator(for: self, pair: pair)
        }
    }

    var navigatorTextSize: Int { Int((webView.pageZoom * 100).rounded()) }

    func showControlWindowUnavailable() {
        window.subtitle = "Control Window unavailable. Reload the sessions window or update the server."
        window.makeKeyAndOrderFront(nil)
    }

    func revealControlWindow() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        if let screen = window.screen, !window.styleMask.contains(.fullScreen) {
            let frame = window.frame
            let preferred = window.frameRect(forContentRect: NSRect(origin: .zero, size: Self.workspaceSize))
            let width = min(screen.visibleFrame.width, max(frame.width, preferred.width))
            let height = min(screen.visibleFrame.height, max(frame.height, preferred.height))
            let expanded = NSRect(x: frame.minX, y: frame.maxY - height, width: width, height: height)
            window.setFrame(window.constrainFrameRect(expanded, to: screen), display: true)
        }
        window.makeKeyAndOrderFront(nil)
    }

    func setNavigatorTextSize(_ size: Int) {
        webView.pageZoom = Double(size) / 100
        updateMinimumSize()
    }

    private func updateMinimumSize() {
        // Below 641 x 501 CSS pixels the web app switches to mobile controls.
        let zoom = webView.pageZoom
        window.contentMinSize = isControlWindow
            ? NSSize(width: 660 * zoom, height: 520 * zoom)
            : NSSize(width: 360, height: 340)
    }

    func receiveWindowTheme(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url, server.contains(url),
              let body = message.body as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: body),
              let theme = try? JSONDecoder().decode(WindowTheme.self, from: data),
              theme.choices.contains(where: { $0.id == theme.selected }) else { return }
        windowTheme = theme
        if window.isKeyWindow { app?.refreshWindowThemeMenu() }
    }

    func selectWindowTheme(_ id: String) {
        guard windowTheme?.choices.contains(where: { $0.id == id }) == true else { return }
        webView.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent('muxdeck:window-theme', { detail: id }));",
            arguments: ["id": id], in: nil, in: .page, completionHandler: nil
        )
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        windowTheme = nil
        if window.isKeyWindow { app?.refreshWindowThemeMenu() }
    }

    private func updateTitle() {
        let title = webView.title.flatMap { $0.isEmpty ? nil : $0 } ?? "Muxdeck"
        let prefix = isControlWindow ? "Control Window" : "Navigator"
        window.title = presentation.isNavigator ? "\(prefix) — \(title)" : title
    }

    func windowWillClose(_ notification: Notification) {
        app?.closed(self)
    }

    func windowDidBecomeKey(_ notification: Notification) {
        app?.refreshWindowThemeMenu()
    }

    private func openExternal(_ url: URL) {
        if ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame == true, let url = action.request.url else {
            decisionHandler(.allow)
            return
        }
        if url.absoluteString == "about:blank" || server.contains(url) {
            decisionHandler(action.shouldPerformDownload ? .download : .allow)
        } else if url.scheme == "blob", action.shouldPerformDownload,
                  let source = action.sourceFrame.request.url, server.contains(source) {
            decisionHandler(.download)
        } else {
            if action.navigationType == .linkActivated { openExternal(url) }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if let pair = openingNavigatorPair, presentation.pair == pair,
           action.sourceFrame.isMainFrame, server.isWorkspacePage(url), url == webView.url {
            openingNavigatorPair = nil
            return app?.openNavigator(for: self, pair: pair, configuration: configuration)?.webView
        }
        if url.absoluteString == "about:blank" || server.contains(url) {
            return app?.openWindow(server: server, url: nil, configuration: configuration).webView
        }
        openExternal(url)
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) { window.close() }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = !parameters.allowsDirectories
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let attachment = disposition?.lowercased().hasPrefix("attachment") == true
        decisionHandler(response.isForMainFrame && (attachment || !response.canShowMIMEType) ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.url : nil)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        showError("Download failed", error: error)
    }

    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodHTTPBasic,
              challenge.protectionSpace.host.lowercased() == server.url.host?.lowercased(),
              challenge.previousFailureCount == 0 else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        let prompt = NSAlert()
        prompt.messageText = "Sign in to Muxdeck"
        prompt.informativeText = server.url.absoluteString
        prompt.addButton(withTitle: "Sign In")
        prompt.addButton(withTitle: "Cancel")
        let username = NSTextField(string: "")
        username.placeholderString = "Username"
        let password = NSSecureTextField(string: "")
        password.placeholderString = "Password"
        let fields = NSStackView(views: [username, password])
        fields.orientation = .vertical
        fields.frame = NSRect(x: 0, y: 0, width: 280, height: 56)
        for field in [username, password] { field.widthAnchor.constraint(equalToConstant: 280).isActive = true }
        prompt.accessoryView = fields
        prompt.window.initialFirstResponder = username
        prompt.beginSheetModal(for: window) { response in
            if response == .alertFirstButtonReturn {
                completionHandler(.useCredential, URLCredential(user: username.stringValue,
                                  password: password.stringValue, persistence: .forSession))
            } else {
                completionHandler(.cancelAuthenticationChallenge, nil)
            }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        showError("Couldn’t open Muxdeck", error: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        showError("Couldn’t open Muxdeck", error: error)
    }

    private func showError(_ title: String, error: any Error) {
        let failure = error as NSError
        // WebKit reports deliberate navigation-policy interruptions with its legacy error code.
        let interruptedByPolicy = failure.domain == "WebKitErrorDomain" && failure.code == 102
        guard window.isVisible, window.attachedSheet == nil,
              !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled),
              !interruptedByPolicy
        else { return }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: window, completionHandler: nil)
    }
}
