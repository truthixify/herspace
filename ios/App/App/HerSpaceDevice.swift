import AVFAudio
import Capacitor
import UIKit
import WebKit
import UserNotifications

@objc(HerSpaceDevice)
public final class HerSpaceDevice: CAPPlugin, CAPBridgedPlugin, NotificationHandlerProtocol {
    static weak var current: HerSpaceDevice?
    private var registrationRequest: CAPPluginCall?
    private var lastOpening: String?
    private let copies = CopyPicker()

    private struct CopyGrant: Decodable {
        let origin: String
        let scope: UUID
        let deviceId: UUID
        let expiresAt: String
        let token: String

        static func check(_ session: String?) -> Bool {
            guard let session, let grant = try? JSONDecoder().decode(CopyGrant.self, from: Data(session.utf8)),
                  !grant.origin.isEmpty, grant.token.utf8.count == 43 else { return false }
            let stamp = ISO8601DateFormatter()
            stamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            guard let expires = stamp.date(from: grant.expiresAt) ?? ISO8601DateFormatter().date(from: grant.expiresAt)
            else { return false }
            return expires > Date()
        }
    }

    public let identifier = "HerSpaceDevice"
    public let jsName = "HerSpaceDevice"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "beginCopy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "appendCopy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finishCopy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardCopy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remoteAddress", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopRemote", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voiceReady", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "privacy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "uncover", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authorization", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveAuthorization", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openIdentity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "drafts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveDrafts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "store", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "paint", returnType: CAPPluginReturnPromise)
    ]
    private let session = ProtectedSession()
    private let pendingAuth = ProtectedSession(account: "authorization")

    private let guardScreen = PrivacyGuard()
    private let file = DraftFile()

    public override func load() {
        Self.current = self
        copies.readable = { [weak self] in
            guard let self else { return false }
            return self.guardScreen.readable && !self.guardScreen.checkSession &&
                UIApplication.shared.applicationState == .active && CopyGrant.check(try? self.session.read())
        }
        bridge?.notificationRouter.pushNotificationHandler = self
        if let response = SceneDelegate.pendingUpdate {
            SceneDelegate.pendingUpdate = nil
            didReceive(response: response)
        }
        let center = NotificationCenter.default
        guardScreen.onChange = { [weak self] in self?.notifyListeners("privacyChanged", data: [:]) }
        center.addObserver(self, selector: #selector(cover), name: UIScene.willDeactivateNotification, object: nil)
        center.addObserver(self, selector: #selector(suspendApp), name: UIScene.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(resumeApp), name: UIScene.didActivateNotification, object: nil)
        center.addObserver(self, selector: #selector(textChanged), name: UIContentSizeCategory.didChangeNotification, object: nil)
        center.addObserver(self, selector: #selector(clockChanged), name: .NSSystemTimeZoneDidChange, object: nil)
        center.addObserver(self, selector: #selector(clockChanged), name: UIApplication.significantTimeChangeNotification, object: nil)
        center.addObserver(self, selector: #selector(stopInput), name: AVAudioSession.mediaServicesWereLostNotification, object: nil)
        center.addObserver(self, selector: #selector(stopInput), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        center.addObserver(self, selector: #selector(audioChange), name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(audioChange), name: AVAudioSession.routeChangeNotification, object: nil)
    }

    @objc func remoteAddress(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.guardScreen.readable, self.registrationRequest == nil else {
                return call.reject("Unlock and try again.")
            }
            self.registrationRequest = call
            UIApplication.shared.registerForRemoteNotifications()
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self, weak call] in
                guard let self, let call, self.registrationRequest === call else { return }
                self.registrationRequest = nil
                call.reject("Device registration could not be confirmed.")
            }
        }
    }

    func registration(_ data: Data?) {
        guard let call = registrationRequest else {
            if data != nil { notifyListeners("remoteUpdate", data: ["event": "changed"]) }
            return
        }
        registrationRequest = nil
        guard guardScreen.readable, let data, !data.isEmpty else {
            return call.reject("Apple notification registration is unavailable.")
        }
        call.resolve(["address": data.map { String(format: "%02x", $0) }.joined()])
    }

    @objc func stopRemote(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.registrationRequest?.reject("Registration canceled.")
            self.registrationRequest = nil
            UIApplication.shared.unregisterForRemoteNotifications()
            let center = UNUserNotificationCenter.current()
            center.getDeliveredNotifications { entries in
                let ids = entries.filter { $0.request.trigger is UNPushNotificationTrigger }.map { $0.request.identifier }
                center.removeDeliveredNotifications(withIdentifiers: ids)
                call.resolve()
            }
        }
    }

    private func report(_ notification: UNNotification, opened: Bool) {
        guard let value = notification.request.content.userInfo["reference"] as? String,
              UUID(uuidString: value)?.uuidString.lowercased() == value else { return }
        DispatchQueue.main.async {
            if opened {
                if self.lastOpening == value { return }
                self.lastOpening = value
            }
            self.notifyListeners("remoteUpdate", data: ["reference": value, "event": opened ? "opened" : "observed"], retainUntilConsumed: true)
        }
    }

    public func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        report(notification, opened: false)
        return []
    }

    public func didReceive(response: UNNotificationResponse) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            report(response.notification, opened: true)
        }
    }

    @objc private func clockChanged(_ note: Notification) {
        notifyListeners("zoneChanged", data: [:])
    }

    @objc private func audioChange(_ note: Notification) {
        if note.name == AVAudioSession.interruptionNotification {
            guard let kind = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  kind == AVAudioSession.InterruptionType.began.rawValue else { return }
        } else {
            guard let value = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: value),
                  reason == .oldDeviceUnavailable || reason == .newDeviceAvailable ||
                  reason == .noSuitableRouteForCategory || reason == .override else { return }
        }
        stopInput()
    }

    @objc private func stopInput() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let web = self.bridge?.webView, web.microphoneCaptureState != .none {
                web.setMicrophoneCaptureState(.none, completionHandler: nil)
            }
            self.notifyListeners("interrupted", data: [:])
        }
    }

    @objc func voiceReady(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let permitted: Bool
            if #available(iOS 17, *) {
                permitted = AVAudioApplication.shared.recordPermission == .granted
            } else {
                permitted = AVAudioSession.sharedInstance().recordPermission == .granted
            }
            let active = self.guardScreen.readable && UIApplication.shared.applicationState == .active
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-SyntheticMicrophone") {
                // The isolated Web Audio source has no microphone permission of its own.
                return call.resolve(["allowed": active])
            }
            #endif
            call.resolve(["allowed": active && (permitted || call.getBool("before") == true)])
        }
    }

    @objc private func cover() {
        guardScreen.cover(bridge?.webView?.window)
    }

    @objc private func suspendApp() {
        guardScreen.suspend()
        copies.cancel()
        stopInput()
    }
    @objc private func resumeApp() { guardScreen.resume() }

    @objc func privacy(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.guardScreen.state()) }
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        DispatchQueue.main.async { self.guardScreen.authenticate(call) }
    }

    @objc func uncover(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let ok = self.guardScreen.reveal(call.getInt("generation"), privateView: call.getBool("privateView") == true)
            call.resolve(["shown": ok])
        }
    }

    @objc func drafts(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.guardScreen.readable else { return call.reject("Unlock this phone first.") }
            do {
                var result: JSObject = [:]
                if let value = try self.file.read() { result["value"] = value }
                call.resolve(result)
            } catch { call.reject("Protected drafts are unavailable.") }
        }
    }

    @objc func saveDrafts(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let value = call.getString("value")
            guard value == nil || self.guardScreen.readable else { return call.reject("Unlock this phone first.") }
            do {
                try self.file.write(value)
                call.resolve()
            } catch { call.reject("Check available space on this phone.") }
        }
    }

    @objc func authorization(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.guardScreen.readable else { return call.reject("Unlock this phone first.") }
            do {
                if let value = try self.pendingAuth.read() { call.resolve(["value": value]) }
                else { call.resolve([:]) }
            } catch { call.reject("Could not open the sign-in request.") }
        }
    }

    @objc func saveAuthorization(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let value = call.getString("value")
            guard value == nil || (self.guardScreen.readable && (value?.utf8.count ?? 0) <= 2048)
                else { return call.reject("Cannot protect the request on this device.") }
            do {
                try self.pendingAuth.write(value)
                call.resolve()
            } catch { call.reject("Could not protect the sign-in request.") }
        }
    }

    @objc func openIdentity(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let config = self.getConfig()
            let approved = ([config.getString("origin") ?? ""] + (config.getString("approved") ?? "").components(separatedBy: ","))
            let endpoint = call.getBool("box") == true ? "/api/box/open?ticket=" : "/api/identity/open?ticket="
            guard self.guardScreen.readable, !(config.getString("linkOrigin") ?? "").isEmpty,
                  let origin = call.getString("origin"), approved.contains(origin),
                  let ticket = call.getString("ticket"), ticket.utf8.count == 43,
                  ticket.range(of: "^[a-zA-Z0-9_-]{43}$", options: .regularExpression) != nil,
                  let url = URL(string: origin + endpoint + ticket), url.scheme == "https"
            else { return call.reject("Check your sign-in service.") }
            UIApplication.shared.open(url, options: [:]) { opened in
                if opened { call.resolve() } else { call.reject("Could not open your browser.") }
            }
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async { self.openSession(call) }
    }

    private func openSession(_ call: CAPPluginCall) {
        guard guardScreen.readable else { return call.reject("Unlock this phone first.") }
        do {
            // Keychain items can outlive the installation that created them.
            if !UserDefaults.standard.bool(forKey: "installed") {
                try session.write(nil)
                try pendingAuth.write(nil)
                try file.write(nil)
                UserDefaults.standard.set(true, forKey: "installed")
            }
            var result: JSObject = ["remote": true, "origin": getConfig().getString("origin") ?? "",
                                    "linkOrigin": getConfig().getString("linkOrigin") ?? "",
                                    "approved": getConfig().getString("approved") ?? ""]
            #if DEBUG
            result["debug"] = true
            #else
            result["debug"] = false
            #endif
            if let grant = try session.read() { result["session"] = grant }
            call.resolve(result)
        } catch {
            call.reject("Unlock your phone to access protected storage.")
        }
    }

    @objc func beginCopy(_ call: CAPPluginCall) {
        guard let id = UUID(uuidString: call.getString("id") ?? ""),
              let format = call.getString("format"), let size = call.getInt("bytes"),
              let hash = call.getString("sha256") else { return call.reject("Invalid file.") }
        DispatchQueue.main.async {
            self.copies.begin(id: id, format: format, bytes: size, sha256: hash) { started in
                if started { call.resolve() } else { call.reject("File unavailable.") }
            }
        }
    }

    @objc func appendCopy(_ call: CAPPluginCall) {
        guard let id = UUID(uuidString: call.getString("id") ?? ""),
              let offset = call.getInt("offset"), let data = call.getString("data")
        else { return call.reject("Invalid file.") }
        DispatchQueue.main.async {
            self.copies.append(id: id, offset: offset, data: data) { count in
                if let count { call.resolve(["received": count]) } else { call.reject("File interrupted.") }
            }
        }
    }

    @objc func finishCopy(_ call: CAPPluginCall) {
        guard let id = UUID(uuidString: call.getString("id") ?? "") else { return call.reject("Invalid file.") }
        DispatchQueue.main.async {
            self.copies.finish(id: id, host: self.bridge?.viewController) { result in
                switch result {
                case .success(let saved): call.resolve(["saved": saved])
                case .failure: call.reject("File unavailable.")
                }
            }
        }
    }

    @objc func discardCopy(_ call: CAPPluginCall) {
        guard let id = UUID(uuidString: call.getString("id") ?? "") else { return call.reject("Invalid file.") }
        DispatchQueue.main.async {
            self.copies.cancel(id: id) { cleaned in
                if cleaned { call.resolve() } else { call.reject("Couldn’t clear the temporary file.") }
            }
        }
    }

    @objc func store(_ call: CAPPluginCall) {
        do {
            try session.write(call.getString("session"))
            if !CopyGrant.check(call.getString("session")) {
                DispatchQueue.main.async {
                    self.copies.cancel { cleaned in
                        if cleaned { call.resolve() } else { call.reject("Couldn’t clear the temporary file.") }
                    }
                }
                return
            }
            call.resolve()
        } catch {
            call.reject("The phone could not save this session securely.")
        }
    }

    private var textScale: CGFloat {
        let baseline = UITraitCollection(preferredContentSizeCategory: .large)
        return UIFont.preferredFont(forTextStyle: .body).pointSize /
            UIFont.preferredFont(forTextStyle: .body, compatibleWith: baseline).pointSize
    }

    @objc private func textChanged() {
        notifyListeners("textScaleChanged", data: ["scale": textScale])
    }

    @objc func paint(_ call: CAPPluginCall) {
        let dark = call.getBool("dark") == true
        DispatchQueue.main.async {
            let window = self.bridge?.webView?.window
            window?.overrideUserInterfaceStyle = dark ? .dark : .light
            window?.backgroundColor = UIColor(named: "Canvas")
            call.resolve(["scale": self.textScale])
        }
    }
}
