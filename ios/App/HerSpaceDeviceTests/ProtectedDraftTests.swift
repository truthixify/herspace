import XCTest
import Security

final class ProtectedDraftTests: XCTestCase {
    func testPendingEntryAcrossBuilds() throws {
        let settings = ProcessInfo.processInfo.environment
        let phase = settings["HERSPACE_UPGRADE_PHASE"]
        let tag = try XCTUnwrap(UUID(uuidString: settings["HERSPACE_UPGRADE_ID"] ?? UUID().uuidString))
        let file = DraftFile(identifier: tag)
        let event = tag.uuidString
        let payload = """
        {"version":1,"scope":"\(event)","endpoint":"https://upgrade.invalid","items":[{"clientEventId":"\(event)","occurredAt":"2026-04-01T02:00:00.000Z","timeZone":"UTC","episodeId":null,"origin":"ios","payload":{"pain_level":0,"mood":null,"symptoms":[],"energy_level":null,"sleep_hours":null,"hydration_glasses":null,"currentOrRecentPregnancy":false,"free_text":"\(event)","minimumLevel":"normal"}}]}
        """
        if phase != "resume" {
            XCTAssertTrue(try file.read() == nil)
            try file.write(payload)
            XCTAssertTrue(try file.read() == payload)
        }
        if phase == "capture" {
            XCTAssertEqual(Bundle.main.infoDictionary?["CFBundleVersion"] as? String, "1")
            print("Protected pending entry retained on the earlier build.")
            return
        }
        if phase == "resume" {
            XCTAssertEqual(Bundle.main.infoDictionary?["CFBundleVersion"] as? String, "2")
            print("Inspecting pending entry after the installed build changed.")
        } else {
            XCTAssertNil(phase)
        }
        XCTAssertTrue(try DraftFile(identifier: tag).read() == payload)
        try file.write(nil)
        XCTAssertTrue(try file.read() == nil)
    }

    func testTimeToConfirmEncryptedDraft() throws {
        var samples: [Int] = []
        for _ in 0..<20 {
            let id = UUID()
            let file = DraftFile(identifier: id)
            defer { try? file.write(nil) }
            let payload = String(repeating: id.uuidString, count: 112)
            XCTAssertNil(try file.read())
            let start = DispatchTime.now().uptimeNanoseconds
            try file.write(payload)
            let verified = try DraftFile(identifier: id).read() == payload
            let elapsed = DispatchTime.now().uptimeNanoseconds - start
            XCTAssertTrue(verified)
            samples.append(Int((elapsed + 999_999) / 1_000_000))
        }
        let sorted = samples.sorted()
        print("HerSpace encrypted write and reopen ms=\(samples) p95=\(sorted[18]) overBudget=\(samples.filter { $0 > 1000 }.count)")
        XCTAssertLessThanOrEqual(sorted[18], 1000)
    }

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
