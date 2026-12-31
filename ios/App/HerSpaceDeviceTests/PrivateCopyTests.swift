import XCTest
import CryptoKit
import UIKit

final class PrivateCopyTests: XCTestCase {
    private let owner = CopyOwner(origin: "https://isolated.invalid", scope: UUID(), deviceId: UUID())
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    private let bytes = Data((0..<(192 * 1024 + 19)).map { UInt8(truncatingIfNeeded: $0) })
    private var sha: String { SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() }

    func testFileAccessRequiresTheApprovedServiceAndUnexpiredSession() throws {
        func session(_ origin: String, _ remaining: TimeInterval = 60) throws -> String {
            let grant = ["origin": origin, "scope": owner.scope.uuidString, "deviceId": owner.deviceId.uuidString,
                         "expiresAt": ISO8601DateFormatter().string(from: Date().addingTimeInterval(remaining)),
                         "token": String(repeating: "z", count: 43)]
            return String(decoding: try JSONSerialization.data(withJSONObject: grant), as: UTF8.self)
        }
        let valid = try session(owner.origin)
        XCTAssertEqual(CopyOwner.current(valid, approved: [owner.origin]), owner)
        XCTAssertNil(CopyOwner.current(valid, approved: ["https://other.invalid"]))
        XCTAssertNil(CopyOwner.current(try session(owner.origin, -1), approved: [owner.origin]))
        XCTAssertNil(CopyOwner.current(nil, approved: [owner.origin]))
        for origin in ["", "https://isolated.invalid/path", "http://isolated.invalid", "http://127.0.0.1:8097"] {
            XCTAssertNil(CopyOwner.current(try session(origin), approved: [origin]))
        }
        let local = try session("http://127.0.0.1:8096")
        XCTAssertEqual(CopyOwner.current(local, approved: []) != nil,
                       Bundle.main.bundleIdentifier == "xyz.herspace.app.development")
    }

    @MainActor
    func testAccountDeviceAndServiceChangesDiscardAnUnfinishedCopy() async {
        let picker = CopyPicker(folder: folder)
        picker.owner = { [owner] in owner }
        let replacements = [
            CopyOwner(origin: owner.origin, scope: UUID(), deviceId: owner.deviceId),
            CopyOwner(origin: owner.origin, scope: owner.scope, deviceId: UUID()),
            CopyOwner(origin: "https://other.invalid", scope: owner.scope, deviceId: owner.deviceId),
        ]
        for replacement in replacements {
            let id = UUID()
            let ready = await withCheckedContinuation { next in
                picker.begin(id: id, format: "brief", bytes: bytes.count, sha256: sha) { next.resume(returning: $0) }
            }
            XCTAssertTrue(ready)
            let refreshed = await withCheckedContinuation { next in
                picker.sessionChanged(to: owner) { next.resume(returning: $0) }
            }
            XCTAssertTrue(refreshed)
            let received = await withCheckedContinuation { next in
                picker.append(id: id, offset: 0, data: bytes.prefix(64).base64EncodedString()) { next.resume(returning: $0) }
            }
            XCTAssertEqual(received, 64)
            let cleaned = await withCheckedContinuation { next in
                picker.sessionChanged(to: replacement) { next.resume(returning: $0) }
            }
            XCTAssertTrue(cleaned)
            XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
            let stale = await withCheckedContinuation { next in
                picker.append(id: id, offset: 64, data: bytes.prefix(32).base64EncodedString()) { next.resume(returning: $0) }
            }
            XCTAssertNil(stale)
        }
    }

    override func tearDownWithError() throws {
        try PrivateCopy.purge(folder)
    }

    func testVerifiedCopyAndNoBackup() throws {
        for format in ["brief", "pdf", "text", "markdown", "history-json", "history-text"] {
            let file = try PrivateCopy(format: format, bytes: bytes.count, sha256: sha, folder: folder)
            let prefix = bytes.prefix(192 * 1024)
            XCTAssertEqual(try file.append(offset: 0, base64: prefix.base64EncodedString()), prefix.count)
            let suffix = bytes.dropFirst(prefix.count)
            XCTAssertEqual(try file.append(offset: prefix.count, base64: suffix.base64EncodedString()), bytes.count)
            let path = try file.checkedURL()
            XCTAssertTrue(try Data(contentsOf: path) == bytes)
            XCTAssertTrue(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
            XCTAssertThrowsError(try file.checkedURL())
            try file.discard()
            XCTAssertFalse(FileManager.default.fileExists(atPath: path.path))
        }
    }

    func testIncompleteChangedReplayedAndUntrustedFilesStayPrivate() throws {
        for (format, size) in [("../file", 3), ("text", 0), ("pdf", 64*1024*1024+1)] {
            XCTAssertThrowsError(try PrivateCopy(format: format, bytes: size, sha256: sha, folder: folder))
        }
        let file = try PrivateCopy(format: "brief", bytes: bytes.count, sha256: sha, folder: folder)
        XCTAssertThrowsError(try file.append(offset: 0, base64: bytes.base64EncodedString()))
        XCTAssertThrowsError(try file.append(offset: 0, base64: "!?"))
        XCTAssertThrowsError(try file.checkedURL())
        let head = bytes.prefix(20)
        _ = try file.append(offset: 0, base64: head.base64EncodedString())
        XCTAssertThrowsError(try file.append(offset: 0, base64: head.base64EncodedString()))
        _ = try file.append(offset: 20, base64: bytes.dropFirst(20).base64EncodedString())
        let path = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first)
        let writer = try FileHandle(forWritingTo: path)
        try writer.write(contentsOf: Data([248]))
        try writer.close()
        XCTAssertThrowsError(try file.checkedURL())
        try file.discard()
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
    }

    @MainActor
    func testBackgroundAndRelaunchRemoveStaging() async throws {
        let file = try PrivateCopy(format: "text", bytes: bytes.count, sha256: sha, folder: folder)
        _ = try file.append(offset: 0, base64: bytes.prefix(64).base64EncodedString())
        XCTAssertTrue(FileManager.default.fileExists(atPath: folder.path))
        let picker = CopyPicker(folder: folder)
        let id = UUID()
        let denied = await withCheckedContinuation { next in
            picker.begin(id: id, format: "text", bytes: bytes.count, sha256: sha) { next.resume(returning: $0) }
        }
        XCTAssertFalse(denied)
        picker.owner = { [owner] in owner }
        let ready = await withCheckedContinuation { next in
            picker.begin(id: id, format: "text", bytes: bytes.count, sha256: sha) { next.resume(returning: $0) }
        }
        XCTAssertTrue(ready)
        let wrong = await withCheckedContinuation { next in
            picker.append(id: UUID(), offset: 0, data: bytes.prefix(32).base64EncodedString()) { next.resume(returning: $0) }
        }
        XCTAssertNil(wrong)
        let count = await withCheckedContinuation { next in
            picker.append(id: id, offset: 0, data: bytes.prefix(32).base64EncodedString()) { next.resume(returning: $0) }
        }
        XCTAssertEqual(count, 32)
        let closed = await withCheckedContinuation { next in picker.cancel { next.resume(returning: $0) } }
        XCTAssertTrue(closed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
    }
    @MainActor
    func testSystemPickerClosesAndForgetsInterruptedCopy() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let host = try XCTUnwrap(scene.windows.first(where: { $0.isKeyWindow })?.rootViewController)
        let id = UUID()
        let picker = CopyPicker(folder: folder)
        picker.owner = { [owner] in owner }
        let ready = await withCheckedContinuation { next in
            picker.begin(id: id, format: "text", bytes: bytes.count, sha256: sha) { next.resume(returning: $0) }
        }
        XCTAssertTrue(ready)
        for offset in [0, 192 * 1024] {
            let part = bytes.dropFirst(offset).prefix(192 * 1024)
            let count = await withCheckedContinuation { next in
                picker.append(id: id, offset: offset, data: part.base64EncodedString()) { next.resume(returning: $0) }
            }
            XCTAssertEqual(count, offset + part.count)
        }
        let returned = expectation(description: "Cancelled transfer")
        var cancelled = false
        picker.finish(id: id, host: host) { result in
            XCTAssertTrue(cancelled, "The picker must stay live during presentation.")
            if case .success = result { XCTFail("An interrupted picker cannot confirm a save.") }
            returned.fulfill()
        }
        let presented = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            host.presentedViewController is UIDocumentPickerViewController && host.presentedViewController?.viewIfLoaded?.window != nil
        }, object: nil)
        await fulfillment(of: [presented], timeout: 5)
        XCTAssertTrue(FileManager.default.fileExists(atPath: folder.path))
        cancelled = true
        picker.cancel()
        await fulfillment(of: [returned], timeout: 4)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in host.presentedViewController == nil }, object: nil)
        await fulfillment(of: [gone], timeout: 4)
    }
}
