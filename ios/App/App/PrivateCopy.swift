import Foundation
import CryptoKit

final class PrivateCopy {
    enum Problem: Error { case invalid, unavailable }
    private static let names = [
        "history-text": "HerSpace.txt", "history-json": "HerSpace.json",
        "brief": "HerSpace.pdf", "pdf": "Report.pdf", "text": "Report.txt", "markdown": "Report.md"
    ]
    private static let ceiling = 64 * 1024 * 1024
    private let folder: URL
    private let file: URL
    private let bytes: Int
    private let sha256: String
    private var writer: FileHandle?
    private(set) var received = 0

    static var folder: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("HerSpaceOutgoing", isDirectory: true)
    }

    static func purge(_ folder: URL = PrivateCopy.folder) throws {
        do {
            try FileManager.default.removeItem(at: folder)
        } catch CocoaError.fileNoSuchFile {}
    }

    init(format: String, bytes: Int, sha256: String, folder: URL = PrivateCopy.folder) throws {
        guard let name = Self.names[format], bytes > 0, bytes <= Self.ceiling,
              sha256.utf8.count == 64, sha256.allSatisfy({ $0.isHexDigit && $0.isASCII && !$0.isUppercase })
        else { throw Problem.invalid }
        self.folder = folder
        self.file = folder.appendingPathComponent(name)
        self.bytes = bytes
        self.sha256 = sha256
        let manager = FileManager.default
        try Self.purge(folder)
        do {
            try manager.createDirectory(at: folder, withIntermediateDirectories: false,
                                        attributes: [.protectionKey: FileProtectionType.complete])
            var privateFolder = folder
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try privateFolder.setResourceValues(values)
            try Data().write(to: file, options: [.withoutOverwriting, .completeFileProtection])
            writer = try FileHandle(forWritingTo: file)
        } catch {
            try? Self.purge(folder)
            throw error
        }
    }

    func append(offset: Int, base64: String) throws -> Int {
        guard let writer, offset == received, !base64.isEmpty, base64.utf8.count <= 256 * 1024,
              let piece = Data(base64Encoded: base64), !piece.isEmpty, received + piece.count <= bytes
        else { throw Problem.invalid }
        try writer.write(contentsOf: piece)
        received += piece.count
        return received
    }

    func checkedURL() throws -> URL {
        guard let writer, received == bytes else { throw Problem.invalid }
        try writer.synchronize()
        try writer.close()
        self.writer = nil
        let reader = try FileHandle(forReadingFrom: file)
        defer { try? reader.close() }
        var hash = SHA256()
        var count = 0
        while let part = try reader.read(upToCount: 192 * 1024), !part.isEmpty {
            count += part.count
            guard count <= bytes else { throw Problem.invalid }
            hash.update(data: part)
        }
        let digest = hash.finalize().map { String(format: "%02x", $0) }.joined()
        guard count == bytes, digest == sha256 else { throw Problem.invalid }
        return file
    }

    func discard() throws {
        try? writer?.close()
        writer = nil
        try Self.purge(folder)
    }
}
