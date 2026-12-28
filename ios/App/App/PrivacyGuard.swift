import Capacitor
import LocalAuthentication
import UIKit

final class PrivacyGuard {
    private let setting = "phoneLockSeconds"
    private var delay: Int { UserDefaults.standard.integer(forKey: setting) }
    private var shield: UILabel?
    private var backgroundAt: ContinuousClock.Instant?
    private var challenge: LAContext?
    private var active = true
    private var generation = 0
    private var locked: Bool
    private var verified = false
    private(set) var checkSession = false
    var readable: Bool { active && !locked }
    var onChange: (() -> Void)?

    init() {
        UserDefaults.standard.register(defaults: [setting: -1])
        locked = UserDefaults.standard.integer(forKey: setting) >= 0
    }

    func cover(_ window: UIWindow?) {
        active = false
        if challenge == nil {
            verified = false
            backgroundAt = .now
            checkSession = true
        }
        generation += 1
        if let window, shield == nil {
            let cover = UILabel(frame: window.bounds)
            cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            cover.backgroundColor = UIColor(named: "Canvas") ?? .systemBackground
            cover.font = .preferredFont(forTextStyle: .title1)
            cover.textColor = .label
            cover.textAlignment = .center
            cover.text = "HerSpace"
            cover.accessibilityViewIsModal = true
            cover.isUserInteractionEnabled = true
            window.addSubview(cover)
            shield = cover
        }
        onChange?()
    }

    func suspend() {
        verified = false
        if backgroundAt == nil { backgroundAt = .now }
        checkSession = true
        challenge?.invalidate()
    }

    func resume() {
        if let start = backgroundAt, delay >= 0, start.duration(to: .now) >= .seconds(delay) {
            locked = true
        }
        backgroundAt = nil
        active = true
        generation += 1
        onChange?()
    }

    func reveal(_ version: Int?, privateView: Bool) -> Bool {
        guard version == generation, active, !privateView || !locked else { return false }
        if privateView { checkSession = false }
        shield?.removeFromSuperview()
        shield = nil
        return true
    }

    func state() -> JSObject {
        let auth = LAContext()
        let biometrics = auth.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        var timebase = mach_timebase_info_data_t()
        mach_timebase_info(&timebase)
        let elapsed = Double(mach_continuous_time()) * Double(timebase.numer) / Double(timebase.denom) / 1_000_000
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        return ["elapsedMs": Int(elapsed), "verified": verified && readable,
                "build": build ?? "", "available": auth.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil),
                "biometric": biometrics, "delay": delay, "locked": locked,
                "active": active, "generation": generation, "checkSession": checkSession]
    }

    func authenticate(_ call: CAPPluginCall) {
        let update = call.getInt("delay")
        guard active, challenge == nil, update.map({ !locked && [-1, 0, 60, 300].contains($0) }) ?? true else {
            return call.reject("Unlock this phone before changing app lock.")
        }
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            return call.reject("Set up a device passcode to use app lock.")
        }
        challenge = context
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Verify it’s you to protect your space.") { success, _ in
            DispatchQueue.main.async {
                self.challenge = nil
                guard success, self.backgroundAt == nil else { return call.reject("Verification cancelled.") }
                if let update { UserDefaults.standard.set(update, forKey: self.setting) }
                self.locked = false
                self.verified = true
                self.generation += 1
                call.resolve(self.state())
                self.onChange?()
            }
        }
    }
}
