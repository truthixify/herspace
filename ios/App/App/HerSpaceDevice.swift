import Capacitor
import Security
import UIKit

struct ProtectedSession {
    private let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "xyz.herspace.app",
        kSecAttrAccount as String: "session"
    ]

    func read() throws -> String? {
        var request = query
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = result as? Data,
              let text = String(data: bytes, encoding: .utf8) else {
            throw CocoaError(.fileReadNoPermission)
        }
        return text
    }

    func write(_ text: String?) throws {
        guard let text else {
            let status = SecItemDelete(query as CFDictionary)
            if status != errSecSuccess && status != errSecItemNotFound {
                throw CocoaError(.fileWriteNoPermission)
            }
            return
        }
        let fields: [String: Any] = [
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData as String: Data(text.utf8)
        ]
        var status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(fields) { _, new in new } as CFDictionary, nil)
        }
        if status != errSecSuccess { throw CocoaError(.fileWriteNoPermission) }
    }
}

@objc(HerSpaceDevice)
public final class HerSpaceDevice: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HerSpaceDevice"
    public let jsName = "HerSpaceDevice"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "store", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "paint", returnType: CAPPluginReturnPromise)
    ]
    private let session = ProtectedSession()

    @objc func open(_ call: CAPPluginCall) {
        do {
            // Keychain items can outlive the installation that created them.
            if !UserDefaults.standard.bool(forKey: "installed") {
                try session.write(nil)
                UserDefaults.standard.set(true, forKey: "installed")
            }
            var result: JSObject = ["origin": getConfig().getString("origin") ?? ""]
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

    @objc func store(_ call: CAPPluginCall) {
        do {
            try session.write(call.getString("session"))
            call.resolve()
        } catch {
            call.reject("The phone could not save this session securely.")
        }
    }

    @objc func paint(_ call: CAPPluginCall) {
        let dark = call.getBool("dark") == true
        DispatchQueue.main.async {
            let window = self.bridge?.webView?.window
            window?.overrideUserInterfaceStyle = dark ? .dark : .light
            window?.backgroundColor = UIColor(named: "Canvas")
            call.resolve()
        }
    }
}
