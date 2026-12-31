import SwiftUI
import WebKit
import Capacitor

private final class CompanionWebView: WKWebView {
    override var inputAccessoryView: UIView? { nil }

    override func accessibilityPerformEscape() -> Bool {
        if endEditing(false) { return true }
        return super.accessibilityPerformEscape()
    }
}

final class CompanionController: CAPBridgeViewController {
    let device = HerSpaceDevice()
    weak var opening: OpeningState?

    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        let web = CompanionWebView(frame: frame, configuration: configuration)
        web.inputAssistantItem.leadingBarButtonGroups = []
        web.inputAssistantItem.trailingBarButtonGroups = []
        return web
    }

    @objc private func keyboardFrame(_ event: Notification) {
        guard let webView, let window = webView.window,
              let frame = event.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
        if let screen = event.object as? UIScreen, screen !== window.screen { return }
        let covered = window.bounds.intersection(window.convert(frame, from: window.screen.coordinateSpace))
        let up = event.name != UIResponder.keyboardWillHideNotification &&
            covered.height > window.safeAreaInsets.bottom + 48
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('herspace-keyboard',{detail:\(up)}))")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        for event in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardFrame(_:)), name: event, object: nil)
        }
        webView?.scrollView.keyboardDismissMode = .interactive
        opening?.watch(self)
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-InterruptInitialDocument") {
            webView?.stopLoading()
        }
        #endif
    }

    #if DEBUG && targetEnvironment(simulator)
    private func configureSimulator(_ controller: WKUserContentController) {
        if ProcessInfo.processInfo.arguments.contains("-InspectSimulatorNotices") {
            let observe = """
            (() => {
              const readout = document.createElement('span');
              readout.className = 'sr-only';
              document.body.append(readout);
              let first;
              async function observe() {
                const { notifications } = await window.Capacitor.nativePromise(
                  'LocalNotifications', 'getDeliveredNotifications', {}
                );
                const ids = notifications.map(n => n.id).filter(id => id > 0);
                if (!first && ids.length === 1) first = ids[0];
                const summary = 'Visible local notices ' + ids.length + (ids.includes(first) ? ' with original' : '');
                if (readout.textContent !== summary) readout.textContent = summary;
                setTimeout(observe, 500);
              }
              observe();
            })();
            """
            controller.addUserScript(WKUserScript(source: observe, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        if ProcessInfo.processInfo.arguments.contains("-InterruptLogUpload") {
            let offline = """
            (() => {
              const online = window.fetch.bind(window);
              window.fetch = (input, options) => String(input?.url ?? input).endsWith('/api/logs')
                ? Promise.reject(new TypeError('Disconnected'))
                : online(input, options);
            })();
            """
            controller.addUserScript(WKUserScript(source: offline, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        if ProcessInfo.processInfo.arguments.contains("-SyntheticMicrophone") {
            let silence = """
            Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
              value: async () => {
                const source = new AudioContext();
                const stream = source.createMediaStreamDestination();
                const silent = source.createConstantSource();
                silent.offset.value = 0;
                silent.connect(stream);
                silent.start();
                await source.resume();
                const track = stream.stream.getAudioTracks()[0];
                const stop = track.stop.bind(track);
                track.stop = () => { if (track.readyState === "ended") return; stop(); silent.stop(); source.close(); };
                return stream.stream;
              }
            });
            """;
            controller.addUserScript(WKUserScript(source: silence, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
    }
    #endif

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(device)
        #if DEBUG && targetEnvironment(simulator)
        if let controller = webView?.configuration.userContentController {
            configureSimulator(controller)
        }
        #endif
        let canvas = UIColor(named: "Canvas")
        webView?.isOpaque = false
        webView?.backgroundColor = canvas
        webView?.scrollView.backgroundColor = canvas
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
    }
}

struct CapacitorView: UIViewControllerRepresentable {
    let opening: OpeningState
    @Environment(\.colorScheme) private var scheme

    func makeUIViewController(context: Context) -> CompanionController {
        let controller = CompanionController()
        controller.opening = opening
        controller.device.darkAppearance = scheme == .dark
        return controller
    }

    func updateUIViewController(_ vc: CompanionController, context: Context) {
        vc.device.darkAppearance = scheme == .dark
    }
}
