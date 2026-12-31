import SwiftUI
import WebKit

@MainActor
final class OpeningState: ObservableObject {
    enum Phase { case opening, delayed, interrupted, ready }
    @Published private(set) var phase = Phase.opening
    private var delay: Task<Void, Never>?
    private weak var controller: CompanionController?

    func watch(_ controller: CompanionController) {
        self.controller = controller
        startOpening()
    }

    private func startOpening() {
        delay?.cancel()
        if phase != .opening { phase = .opening }
        // WebKit may stop before its first frame without reporting a navigation failure.
        delay = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            if self?.phase == .opening { self?.phase = .delayed }
        }
    }

    // PhoneScreen asks to uncover after two animation frames and a native privacy check.
    func painted() {
        guard phase != .ready else { return }
        guard let url = controller?.webView?.url,
              url.scheme == "capacitor", url.host == "localhost" else {
            phase = .interrupted
            return
        }
        delay?.cancel()
        phase = .ready
    }

    func retry() {
        guard phase == .interrupted || phase == .delayed, let controller else { return }
        startOpening()
        controller.loadWebView()
    }
}

struct OpeningScreen: View {
    @StateObject private var state = OpeningState()
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tint: Color {
        scheme == .dark
            ? Color(red: 0.945, green: 0.6, blue: 0.478)
            : Color(red: 0.624, green: 0.286, blue: 0.196)
    }

    private func openingLabel(_ time: Date) -> Text {
        if reduceMotion { return Text("Opening HerSpace…") }
        var label = AttributedString("Opening HerSpace...")
        let visible = Int(time.timeIntervalSinceReferenceDate / 0.4) % 3 + 1
        if visible < 3 {
            let firstHidden = label.characters.index(label.endIndex, offsetBy: visible - 3)
            label[firstHidden...].foregroundColor = .clear
        }
        return Text(label)
    }

    private var recovery: some View {
        VStack(spacing: 16) {
            if state.phase == .delayed {
                TimelineView(.animation(minimumInterval: 0.4, paused: reduceMotion)) { tick in
                    openingLabel(tick.date)
                        .font(.system(.title2, design: .serif, weight: .medium))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityLabel("Opening HerSpace…")
                }
            } else {
                Text("Can’t open HerSpace")
                    .font(.title2.bold())
                    .fixedSize(horizontal: false, vertical: true)
            }
            if state.phase == .interrupted {
                Text(BundledUrgentHelp.summary)
            }
            Button { state.retry() } label: {
                Text("Try again").frame(minWidth: 44, minHeight: 48)
            }
            .tint(tint)
        }
        .padding(.horizontal)
        .multilineTextAlignment(.center)
    }

    var body: some View {
        ZStack {
            CapacitorView(opening: state)
                .background(Color("Canvas"))
                .ignoresSafeArea(.container)
                .accessibilityHidden(state.phase != .ready)
                .allowsHitTesting(state.phase == .ready)
            if state.phase != .ready {
                Color("Canvas").ignoresSafeArea()
                if state.phase == .opening {
                    Image("Splash").accessibilityHidden(true)
                } else {
                    ViewThatFits(in: .vertical) {
                        recovery
                        ScrollView { recovery.frame(maxWidth: .infinity) }
                    }
                }
            }
        }
    }
}
