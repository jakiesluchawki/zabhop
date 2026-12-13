import Capacitor
import WebKit

// WKUserContentController retains its handlers, so never register the
// controller itself. Only a message from our bundled main frame can dismiss
// the launch UI; the message carries no participant data or plan token.
private final class PlannerReadyHandler: NSObject, WKScriptMessageHandler {
    weak var owner: BridgeViewController?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "capacitor",
              message.frameInfo.securityOrigin.host == "localhost",
              let request = message.body as? String else { return }
        owner?.didRender(request)
    }
}

final class BridgeViewController: CAPBridgeViewController {
    static var pendingPlanFragment: String?
    private var planURL: URL?
    private var readinessCheck: Task<Void, Never>?
    private var readinessTimeout: Task<Void, Never>?
    private var recoveryButton: UIButton?
    private var launchPanel: UIStackView?
    private var renderedOnce = false
    private var pendingRequest = ""
    #if DEBUG
    private var simulateEmptyLaunch = ProcessInfo.processInfo.arguments.contains("-PogodaParkEmptyLaunch")
    private var waitingForInjectedRetry = false
    #endif

    // Capacitor 8 queries two opt-in flags via synchronous JS dialogs before
    // parsing any HTML. On repeated launches WebKit can wait indefinitely for
    // that IPC. Answer only those two config reads in the bundled main frame,
    // before native-bridge.js runs. Never intercept actual cookie/HTTP calls.
    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        let bootstrap = """
        (() => {
          if (location.protocol !== "capacitor:" || location.hostname !== "localhost") return;
          const original = window.prompt;
          const flags = new Set(['{"type":"CapacitorCookies.isEnabled"}', '{"type":"CapacitorHttp"}']);
          function readConfig(message, ...args) {
            if (!flags.delete(message)) return original.call(window, message, ...args);
            if (!flags.size) window.prompt = original;
            return "false";
          }
          window.prompt = readConfig;
          document.addEventListener("DOMContentLoaded", () => {
            if (window.prompt === readConfig) window.prompt = original;
          }, {once: true});
        })();
        """
        configuration.userContentController.addUserScript(WKUserScript(
            source: bootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true
        ))
        return super.webView(with: frame, configuration: configuration)
    }

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(PogodaParkPDFPlugin())
        let handler = PlannerReadyHandler()
        handler.owner = self
        webView?.configuration.userContentController.add(handler, name: "pogodaParkReady")
        webView?.isOpaque = false
        webView?.backgroundColor = UIColor(red: 1, green: 248.0 / 255, blue: 240.0 / 255, alpha: 1)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        #if DEBUG
        if simulateEmptyLaunch {
            simulateEmptyLaunch = false
            waitingForInjectedRetry = true
            webView?.loadHTMLString("<body></body>", baseURL: nil)
        }
        #endif
        openPendingPlan()
        if !renderedOnce { showLoading() }
        checkContent()
    }

    fileprivate func didRender(_ request: String) {
        #if DEBUG
        if waitingForInjectedRetry { return }
        #endif
        guard request == pendingRequest else { return }
        renderedOnce = true
        planURL = nil
        readinessCheck?.cancel()
        readinessTimeout?.cancel()
        clearRecovery()
    }

    private func showLoading() {
        guard launchPanel == nil, let window = view.window else { return }
        let title = UILabel()
        title.font = UIFont(name: "Georgia", size: 28) ?? .preferredFont(forTextStyle: .title1)
        title.text = "PogodaPark"
        let message = UILabel()
        message.text = "Otwieram planer…"
        message.font = .preferredFont(forTextStyle: .body)
        message.adjustsFontForContentSizeCategory = true
        let olive = UIColor(red: 92/255, green: 89/255, blue: 53/255, alpha: 1)
        for label in [title, message] {
            label.textColor = olive
            label.textAlignment = .center
            label.numberOfLines = 0
        }
        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.color = olive
        spinner.startAnimating()
        let panel = UIStackView(arrangedSubviews: [title, message, spinner])
        panel.axis = .vertical
        panel.alignment = .center
        panel.spacing = 12
        panel.isLayoutMarginsRelativeArrangement = true
        panel.directionalLayoutMargins = .init(top: 22, leading: 22, bottom: 22, trailing: 22)
        panel.backgroundColor = webView?.backgroundColor
        panel.layer.cornerRadius = 20
        panel.translatesAutoresizingMaskIntoConstraints = false
        window.addSubview(panel)
        NSLayoutConstraint.activate([
            panel.centerXAnchor.constraint(equalTo: window.safeAreaLayoutGuide.centerXAnchor),
            panel.centerYAnchor.constraint(equalTo: window.safeAreaLayoutGuide.centerYAnchor),
            panel.widthAnchor.constraint(lessThanOrEqualTo: window.safeAreaLayoutGuide.widthAnchor, constant: -24)
        ])
        launchPanel = panel
    }

    // A WKWebView can exist before a single usable control has rendered.
    // Check on launch/foreground only. Never reload a populated page or
    // spin if WebKit stops responding. A manual retry stays available.
    func checkContent(afterRetry: Bool = false) {
        readinessCheck?.cancel()
        readinessTimeout?.cancel()
        readinessCheck = Task { @MainActor [weak self] in
            do { try await Task.sleep(nanoseconds: 6_000_000_000) } catch { return }
            guard let self, let webView, self.view.window?.windowScene?.activationState == .foregroundActive else { return }
            let timeout = Task { @MainActor [weak self] in
                do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
                if !Task.isCancelled &&
                    self?.view.window?.windowScene?.activationState == .foregroundActive {
                    self?.offerRetry()
                }
            }
            self.readinessTimeout = timeout
            defer { timeout.cancel() }
            let rendered = try? await webView.evaluateJavaScript("document.querySelector('#root main') ? (new URLSearchParams(location.search).get('open') || '') : false")
            guard !Task.isCancelled, self.view.window?.windowScene?.activationState == .foregroundActive else { return }
            if let request = rendered as? String, request == self.pendingRequest {
                self.didRender(request)
            } else if !afterRetry && !webView.isLoading && rendered as? Bool == false {
                self.retryLaunch()
            } else {
                self.offerRetry()
            }
        }
    }

    private func clearRecovery() {
        recoveryButton?.removeFromSuperview()
        recoveryButton = nil
        launchPanel?.removeFromSuperview()
        launchPanel = nil
    }

    private func offerRetry() {
        guard recoveryButton == nil else { return }
        showLoading()
        guard let launchPanel else { return }
        var configuration = UIButton.Configuration.filled()
        configuration.baseBackgroundColor = UIColor(red: 97/255, green: 48/255, blue: 196/255, alpha: 1)
        let button = UIButton(configuration: configuration)
        button.setTitle("Otwórz ponownie PogodaPark", for: .normal)
        button.titleLabel?.numberOfLines = 0
        button.titleLabel?.textAlignment = .center
        button.addTarget(self, action: #selector(retryLaunch), for: .touchUpInside)
        button.translatesAutoresizingMaskIntoConstraints = false
        launchPanel.addArrangedSubview(button)
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
        recoveryButton = button
    }

    @objc private func retryLaunch() {
        clearRecovery()
        showLoading()
        #if DEBUG
        waitingForInjectedRetry = false
        if ProcessInfo.processInfo.arguments.contains("-PogodaParkEmptyLaunch") {
            webView?.accessibilityIdentifier = "PogodaParkRetriedEmptyLaunch"
        }
        #endif
        if let planURL { webView?.load(URLRequest(url: planURL)) }
        else { pendingRequest = ""; loadWebView() }
        checkContent(afterRetry: true)
    }

    func openPendingPlan() {
        guard let fragment = Self.pendingPlanFragment, let webView else { return }
        Self.pendingPlanFragment = nil
        var target = URLComponents(string: "capacitor://localhost/")!
        pendingRequest = UUID().uuidString
        target.queryItems = [URLQueryItem(name: "open", value: pendingRequest)]
        target.fragment = fragment
        guard let url = target.url else { return }
        // Reload the bundled entry point so both cold and warm links take the
        // same backwards-compatible route through the shared-plan decoder.
        planURL = url
        clearRecovery()
        showLoading()
        webView.load(URLRequest(url: url))
        checkContent()
    }

    static func acceptPlanLink(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "pogodapark" else { return false }
        let fragment = url.fragment ?? (url.host == "p" ? "p" + url.path : "")
        let short = fragment.range(of: "^p/[A-Za-z0-9_-]{16}$", options: .regularExpression) != nil
        let legacy = fragment.hasPrefix("plan=") && fragment.count <= 30_000
        guard short || legacy else { return false }
        pendingPlanFragment = fragment
        return true
    }
}
