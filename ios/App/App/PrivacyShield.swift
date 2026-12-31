import UIKit

final class PrivacyShield: UILabel {
    init() {
        super.init(frame: .zero)
        autoresizingMask = [.flexibleWidth, .flexibleHeight]
        backgroundColor = UIColor(named: "Canvas") ?? .systemBackground
        font = .preferredFont(forTextStyle: .title1)
        adjustsFontForContentSizeCategory = true
        textColor = .label
        textAlignment = .center
        text = "HerSpace"
        accessibilityViewIsModal = true
        isUserInteractionEnabled = true
        isOpaque = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    func cover(_ window: UIWindow) {
        frame = window.bounds
        if superview === window {
            window.bringSubviewToFront(self)
        } else {
            window.addSubview(self)
        }
    }
}
