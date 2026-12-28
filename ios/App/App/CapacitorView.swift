import SwiftUI
import WebKit
import Capacitor

final class CompanionController: CAPBridgeViewController {
    #if DEBUG && targetEnvironment(simulator)
    private func configureSimulator(_ controller: WKUserContentController) {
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
        bridge?.registerPluginInstance(HerSpaceDevice())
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
    func makeUIViewController(context: Context) -> CompanionController { CompanionController() }
    func updateUIViewController(_ vc: CompanionController, context: Context) {}
}
