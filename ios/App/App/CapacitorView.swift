import SwiftUI
import Capacitor

final class CompanionController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(HerSpaceDevice())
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
