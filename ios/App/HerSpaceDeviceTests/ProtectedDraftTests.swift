import XCTest
import Security

final class ProtectedDraftTests: XCTestCase {
    func testReopenAfterAtomicWriteAndForget() throws {
        let tag = UUID()
        let file = DraftFile(identifier: tag)
        let payload = UUID().uuidString
        let key = ProtectedSession(account: "draft-key-" + tag.uuidString)
        defer { try? file.write(nil) }
        XCTAssertTrue(try file.read() == nil)
        try file.write(payload)

        let folder = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
            .appendingPathComponent("Private", isDirectory: true)
        let url = folder.appendingPathComponent("drafts-" + tag.uuidString)
        XCTAssertTrue(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        let ciphertext = try Data(contentsOf: url)
        XCTAssertNil(ciphertext.range(of: Data(payload.utf8)))
        XCTAssertTrue(try key.read() != nil)
        XCTAssertTrue(try DraftFile(identifier: tag).read() == payload)
        try ciphertext.dropLast().write(to: url, options: [.atomic, .completeFileProtection])
        XCTAssertThrowsError(try file.read())
        XCTAssertTrue(try Data(contentsOf: url) == ciphertext.dropLast())
        try ciphertext.write(to: url, options: [.atomic, .completeFileProtection])
        XCTAssertTrue(try file.read() == payload)
        try file.write(nil)
        XCTAssertTrue(try file.read() == nil)
        XCTAssertTrue(try key.read() == nil)
        try file.write(nil)
    }

    func testMissingKeyDoesNotReplaceProtectedRecord() throws {
        let tag = UUID()
        let file = DraftFile(identifier: tag)
        let key = ProtectedSession(account: "draft-key-" + tag.uuidString)
        defer { try? file.write(nil) }
        let marker = UUID().uuidString
        try file.write(marker)
        let secret = try XCTUnwrap(key.read())
        try key.write(nil)
        XCTAssertThrowsError(try DraftFile(identifier: tag).read())
        XCTAssertTrue(try key.read() == nil)
        try key.write(secret)
        XCTAssertTrue(try file.read() == marker)
    }
}
