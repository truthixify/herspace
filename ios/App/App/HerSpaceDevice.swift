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
    private var microphoneRequest: CAPPluginCall?
    private var permissionRequest: CAPPluginCall?
    private var recording: VoiceCapture?
    private var reply: SpokenReply?
    private var audioOwner: CopyOwner?
    #if !DEBUG
    private var signIn: HostedSignIn?
    #if !HERSPACE_RESTRICTED_AUTH
    @MainActor func receiveUniversalLink(_ url: URL) -> Bool {
        signIn?.receiveUniversalLink(url) == true
    }
    #endif
    #endif

    private func copyOwner(_ session: String?) -> CopyOwner? {
        let config = getConfig()
        let origins = [config.getString("origin") ?? ""] +
            (config.getString("approved") ?? "").components(separatedBy: ",")
        return CopyOwner.current(session, approved: Set(origins))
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
        CAPPluginMethod(name: "microphoneAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "speechPart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playReply", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopReply", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "beginRecording", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endRecording", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recordingPart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardRecording", returnType: CAPPluginReturnPromise),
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
        copies.owner = { [weak self] in
            guard let self, self.guardScreen.readable, !self.guardScreen.checkSession,
                  UIApplication.shared.applicationState == .active else { return nil }
            return self.copyOwner(try? self.session.read())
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
        center.addObserver(self, selector: #selector(displayChanged), name: UIContentSizeCategory.didChangeNotification, object: nil)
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
            self.cancelRecording()
            self.clearReply()
            self.audioOwner = nil
            if let web = self.bridge?.webView, web.microphoneCaptureState != .none {
                web.setMicrophoneCaptureState(.none, completionHandler: nil)
            }
            self.notifyListeners("interrupted", data: [:])
        }
    }

    private var hasMicrophonePermission: Bool {
        if #available(iOS 17, *) { return AVAudioApplication.shared.recordPermission == .granted }
        return AVAudioSession.sharedInstance().recordPermission == .granted
    }

    private func requestMicrophone(_ completion: @escaping @Sendable (Bool) -> Void) {
        if #available(iOS 17, *) {
            AVAudioApplication.requestRecordPermission(completionHandler: completion)
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission(completion)
        }
    }

    @objc func microphoneAccess(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.audioAvailable, self.copyOwner(try? self.session.read()) != nil else {
                return call.reject("Unlock this device first.")
            }
            let undetermined: Bool
            if #available(iOS 17, *) {
                undetermined = AVAudioApplication.shared.recordPermission == .undetermined
            } else {
                undetermined = AVAudioSession.sharedInstance().recordPermission == .undetermined
            }
            guard undetermined, call.getBool("ask") == true else {
                return call.resolve(["state": undetermined ? "prompt" : self.hasMicrophonePermission ? "granted" : "denied"])
            }
            guard self.permissionRequest == nil, self.microphoneRequest == nil else {
                return call.reject("A microphone request is already open.")
            }
            self.permissionRequest = call
            self.requestMicrophone { [weak self] granted in
                DispatchQueue.main.async {
                    let pending = self?.permissionRequest
                    self?.permissionRequest = nil
                    pending?.resolve(["state": granted ? "granted" : "denied"])
                }
            }
        }
    }

    private var audioAvailable: Bool {
        guardScreen.readable && !guardScreen.checkSession && UIApplication.shared.applicationState == .active
    }

    private func bindAudio() -> Bool {
        guard audioAvailable, let current = copyOwner(try? session.read()),
              audioOwner == nil || audioOwner == current else { return false }
        audioOwner = current
        return true
    }

    private func clearReply() {
        reply?.close()
        reply = nil
    }

    @objc func speechPart(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("id"), self.reply == nil || self.reply?.id == id else {
                return call.reject("Reply unavailable.")
            }
            do {
                guard self.audioAvailable, self.recording == nil, self.microphoneRequest == nil,
                      let offset = call.getInt("offset"), let data = call.getString("data"),
                      let size = call.getInt("size") else { throw SpokenReply.Failure.invalid }
                if self.reply == nil {
                    guard offset == 0, self.bindAudio() else { throw SpokenReply.Failure.invalid }
                    let page = try SpokenReply(id: id, size: size)
                    page.position = { [weak self] ms in
                        guard let self, self.reply?.id == id else { return }
                        guard self.audioAvailable else { self.stopInput(); return }
                        self.notifyListeners("speechUpdate", data: ["id": id, "positionMs": ms])
                    }
                    page.ended = { [weak self] success in
                        guard let self, self.reply?.id == id else { return }
                        self.reply = nil
                        self.notifyListeners("speechUpdate", data: ["id": id, "ended": true, "failed": !success])
                    }
                    self.reply = page
                }
                try self.reply?.append(offset: offset, size: size, data: data)
                call.resolve()
            } catch {
                self.clearReply()
                call.reject("Reply unavailable.")
            }
        }
    }

    @objc func playReply(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let reply = self.reply, reply.id == call.getString("id") else {
                return call.reject("Reply unavailable.")
            }
            do {
                guard self.bindAudio() else { throw SpokenReply.Failure.unavailable }
                try reply.play()
                call.resolve()
            } catch {
                self.clearReply()
                call.reject("Could not play this reply.")
            }
        }
    }

    @objc func stopReply(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.reply?.id == call.getString("id") { self.clearReply() }
            call.resolve()
        }
    }

    private func cancelRecording() {
        microphoneRequest?.reject("Microphone access unavailable.")
        microphoneRequest = nil
        recording?.discard()
        recording = nil
    }

    private func startIfReady() {
        guard let call = microphoneRequest, audioAvailable, hasMicrophonePermission,
              let id = call.getString("id") else { return }
        guard bindAudio() else { cancelRecording(); return }
        microphoneRequest = nil
        let input = VoiceCapture(id: id)
        recording = input
        input.interrupted = { [weak self] in self?.stopInput() }
        input.update = { [weak self] level, limit in
            guard let self, self.recording?.id == id else { return }
            guard self.audioAvailable, self.hasMicrophonePermission else { self.stopInput(); return }
            self.notifyListeners("recordingUpdate", data: ["id": id, "level": level, "limit": limit])
        }
        do {
            try input.start()
            call.resolve()
        } catch {
            cancelRecording()
            call.reject("Microphone unavailable.")
        }
    }

    @objc func beginRecording(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.recording == nil, self.microphoneRequest == nil, self.permissionRequest == nil, self.bindAudio(),
                  let id = call.getString("id"), UUID(uuidString: id) != nil else {
                return call.reject("Microphone unavailable.")
            }
            self.clearReply()
            self.microphoneRequest = call
            if self.hasMicrophonePermission { self.startIfReady(); return }
            let completion: @Sendable (Bool) -> Void = { [weak self] granted in
                DispatchQueue.main.async {
                    guard let self, self.microphoneRequest?.getString("id") == id else { return }
                    guard granted else { self.cancelRecording(); return }
                    self.startIfReady()
                    if self.microphoneRequest != nil {
                        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(5)) { [weak self] in
                            if self?.microphoneRequest?.getString("id") == id { self?.cancelRecording() }
                        }
                    }
                }
            }
            self.requestMicrophone(completion)
        }
    }

    @objc func endRecording(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let input = self.recording, input.id == call.getString("id") else {
                return call.reject("Recording unavailable.")
            }
            guard self.bindAudio(), self.hasMicrophonePermission, let frames = try? input.finish() else {
                self.cancelRecording()
                return call.reject("Recording interrupted.")
            }
            call.resolve(["frames": frames, "rate": VoiceSamples.rate, "limit": input.limited])
        }
    }

    @objc func recordingPart(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let input = self.recording, input.id == call.getString("id") else {
                return call.reject("Recording unavailable.")
            }
            guard self.audioAvailable, self.hasMicrophonePermission, let offset = call.getInt("offset"),
                  let (data, last) = try? input.next(offset) else {
                self.cancelRecording()
                return call.reject("Recording interrupted.")
            }
            if last { self.cancelRecording() }
            call.resolve(["data": data])
        }
    }

    @objc func discardRecording(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let id = call.getString("id"), id == self.microphoneRequest?.getString("id") || id == self.recording?.id {
                self.cancelRecording()
            }
            call.resolve()
        }
    }

    @objc func voiceReady(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let active = self.guardScreen.readable && UIApplication.shared.applicationState == .active
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-SyntheticMicrophone") {
                // The isolated Web Audio source has no microphone permission of its own.
                return call.resolve(["allowed": active])
            }
            #endif
            call.resolve(["allowed": active && self.bindAudio() && (self.hasMicrophonePermission || call.getBool("before") == true),
                          "capture": true])
        }
    }

    @objc private func cover() {
        guardScreen.cover(bridge?.webView?.window)
        clearReply()
        if recording != nil { cancelRecording() }
    }

    @objc private func suspendApp() {
        guardScreen.suspend()
        copies.cancel()
        stopInput()
    }
    @MainActor private var opening: OpeningState? {
        (bridge?.viewController as? CompanionController)?.opening
    }

    @MainActor @objc private func resumeApp() {
        guardScreen.resume(showingOpening: opening.map { $0.phase != .ready } ?? false)
    }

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
            if ok {
                self.opening?.painted()
                self.startIfReady()
            }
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
            #if !DEBUG
            if call.getBool("box") != true {
                #if HERSPACE_RESTRICTED_AUTH
                guard origin == config.getString("origin") else {
                    return call.reject("Check your sign-in service.")
                }
                #endif
                guard self.signIn == nil, let window = self.bridge?.webView?.window,
                      let links = config.getString("linkOrigin"), links != origin,
                      let callback = SignInCallback(linkOrigin: links) else {
                    return call.reject("Unable to open sign-in. Please try again.")
                }
                let signIn = HostedSignIn(window: window, callback: callback)
                self.signIn = signIn
                signIn.open(url) { [weak self] result in
                    self?.signIn = nil
                    switch result {
                    case .returned(let reply): call.resolve(["reply": reply])
                    case .cancelled: call.resolve(["cancelled": true])
                    case .failed: call.resolve(["failed": true])
                    }
                }
                return
            }
            #endif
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
            result["authenticationSession"] = true
            #if HERSPACE_RESTRICTED_AUTH
            result["remote"] = false
            #endif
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
            let value = call.getString("session")
            try session.write(value)
            DispatchQueue.main.async {
                let owner = self.copyOwner(value)
                if self.audioOwner != nil && self.audioOwner != owner { self.stopInput() }
                self.copies.sessionChanged(to: owner) { cleaned in
                    if cleaned { call.resolve() } else { call.reject("Couldn’t clear the temporary file.") }
                }
            }
        } catch {
            call.reject("The phone could not save this session securely.")
        }
    }

    private var textScale: CGFloat {
        let baseline = UITraitCollection(preferredContentSizeCategory: .large)
        return UIFont.preferredFont(forTextStyle: .body).pointSize /
            UIFont.preferredFont(forTextStyle: .body, compatibleWith: baseline).pointSize
    }

    var darkAppearance: Bool? {
        didSet {
            guard oldValue != darkAppearance, bridge != nil else { return }
            displayChanged()
        }
    }

    private var display: [String: Any] {
        let style = bridge?.webView?.window?.windowScene?.traitCollection.userInterfaceStyle
        return [
            "scale": textScale,
            "tablet": UIDevice.current.userInterfaceIdiom == .pad,
            "dark": darkAppearance ?? (style == .dark)
        ]
    }

    @objc private func displayChanged() {
        notifyListeners("displayChanged", data: display)
    }

    @objc func paint(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let window = self.bridge?.webView?.window
            window?.backgroundColor = UIColor(named: "Canvas")
            call.resolve(self.display)
        }
    }
}
