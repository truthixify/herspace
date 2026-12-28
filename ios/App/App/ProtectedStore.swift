import CryptoKit
import Foundation
import Security

struct ProtectedSession {
    var account = "session"
    private var query: [String: Any] { [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "xyz.herspace.app",
        kSecAttrAccount as String: account
    ] }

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
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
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
        if status != errSecSuccess { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }
}

struct DraftFile {
    private let secret: ProtectedSession
    private let filename: String

    init(identifier: UUID? = nil) {
        let suffix = identifier.map { "-" + $0.uuidString } ?? ""
        secret = ProtectedSession(account: "draft-key" + suffix)
        filename = "drafts" + suffix
    }

    private let binding = Data("xyz.herspace.app.drafts.v1".utf8)

    private func location() throws -> URL {
        let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var folder = root.appendingPathComponent("Private", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        return folder.appendingPathComponent(filename)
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
        let bytes: Data
        do {
            bytes = try Data(contentsOf: file)
        } catch CocoaError.fileReadNoSuchFile {
            return nil
        }
        let box = try AES.GCM.SealedBox(combined: bytes)
        let data = try AES.GCM.open(box, using: key(create: false), authenticating: binding)
        guard let text = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadCorruptFile) }
        return text
    }

    func write(_ text: String?) throws {
        let file = try location()
        guard let text else {
            do {
                try FileManager.default.removeItem(at: file)
            } catch CocoaError.fileNoSuchFile {}
            try secret.write(nil)
            return
        }
        let box = try AES.GCM.seal(Data(text.utf8), using: key(create: true), authenticating: binding)
        guard let bytes = box.combined else { throw CocoaError(.fileWriteUnknown) }
        try bytes.write(to: file, options: [.atomic, .completeFileProtection])
        guard try Data(contentsOf: file) == bytes else { throw CocoaError(.fileWriteUnknown) }
    }
}
