import Capacitor
import CryptoKit
import LocalAuthentication
import UIKit

struct DraftFile {
    private let secret = ProtectedSession(account: "draft-key")
    private let binding = Data("xyz.herspace.app.drafts.v1".utf8)

    private func location() throws -> URL {
        let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var folder = root.appendingPathComponent("Private", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        return folder.appendingPathComponent("drafts")
    }

    private func key(create: Bool) throws -> SymmetricKey {
        if let text = try secret.read() {
            guard let bytes = Data(base64Encoded: text), bytes.count == 32 else {
                throw CocoaError(.fileReadCorruptFile)
            }
            return SymmetricKey(data: bytes)
        }
        guard create else { throw CocoaError(.fileReadNoPermission) }
        let key = SymmetricKey(size: .bits256)
        try secret.write(key.withUnsafeBytes { Data($0).base64EncodedString() })
        return key
    }

    func read() throws -> String? {
        let file = try location()
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        let box = try AES.GCM.SealedBox(combined: Data(contentsOf: file))
        let data = try AES.GCM.open(box, using: key(create: false), authenticating: binding)
        guard let text = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadCorruptFile) }
        return text
    }

    func write(_ text: String?) throws {
        let file = try location()
        guard let text else {
            if FileManager.default.fileExists(atPath: file.path) {
                try FileManager.default.removeItem(at: file)
            }
            try secret.write(nil)
            return
        }
        let box = try AES.GCM.seal(Data(text.utf8), using: key(create: true), authenticating: binding)
        guard let bytes = box.combined else { throw CocoaError(.fileWriteUnknown) }
        try bytes.write(to: file, options: [.atomic, .completeFileProtection])
    }
}

final class PrivacyGuard {
    private let setting = "phoneLockSeconds"
    private var delay: Int { UserDefaults.standard.integer(forKey: setting) }
    private var shield: UILabel?
    private var backgroundAt: ContinuousClock.Instant?
    private var challenge: LAContext?
    private var active = true
    private var generation = 0
    private var locked: Bool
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
        return ["available": auth.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil),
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
                self.generation += 1
                call.resolve(self.state())
                self.onChange?()
            }
        }
    }
}
