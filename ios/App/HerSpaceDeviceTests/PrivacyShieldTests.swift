import UIKit
import XCTest

final class PrivacyShieldTests: XCTestCase {
    @MainActor
    func testCoverStaysOpaqueAndFillsWindowThroughResize() throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.bounds = CGRect(x: 0, y: 0, width: 820, height: 1180)
        let shield = PrivacyShield()
        shield.cover(window)
        XCTAssertTrue(shield.isOpaque)
        XCTAssertTrue(shield.isUserInteractionEnabled)
        XCTAssertTrue(shield.accessibilityViewIsModal)
        XCTAssertEqual(shield.text, "HerSpace")
        let color = try XCTUnwrap(shield.backgroundColor)
        for style in [UIUserInterfaceStyle.light, .dark] {
            XCTAssertEqual(color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style)).cgColor.alpha, 1)
        }
        for size in [CGSize(width: 1180, height: 820), CGSize(width: 375, height: 820),
                     CGSize(width: 820, height: 1180)] {
            window.bounds.size = size
            window.layoutIfNeeded()
            XCTAssertEqual(shield.frame, window.bounds)
        }
        window.addSubview(UIView())
        shield.cover(window)
        XCTAssertTrue(window.subviews.last === shield)
        XCTAssertEqual(window.subviews.filter { $0 === shield }.count, 1)
        shield.removeFromSuperview()
        XCTAssertNil(shield.superview)
    }
}
