import XCTest

#if targetEnvironment(simulator)
final class CompanionTests: XCTestCase {
    private let app = XCUIApplication()

    private func tap(_ title: String) {
        let item = app.buttons[title].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 6), title)
        item.tap()
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
        app.launchArguments.append("-SyntheticMicrophone")
        app.launch()
    }

    private func pair() {
        if app.buttons["Account & privacy"].waitForExistence(timeout: 2) {
            leave()
        }
        tap("Start privately")
        let picker = app.descendants(matching: .any)
            .matching(NSPredicate(format: "value == 'Choose a test identity' OR label == 'Choose a test identity'")).firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 4))
        picker.tap()
        let june = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'June'")).firstMatch
        XCTAssertTrue(june.waitForExistence(timeout: 4))
        june.tap()
        tap("Verify and continue")
        if app.buttons["Skip for now"].waitForExistence(timeout: 3) {
            tap("Skip for now")
        }
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
    }

    private func leave() {
        tap("Account & privacy")
        tap("Sign out")
        tap("Confirm sign out")
        XCTAssertTrue(app.buttons["Start privately"].waitForExistence(timeout: 6))
    }

    func testPairAndResume() {
        pair()
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Start privately"].exists)
        leave()
    }

    func testPhoneReminders() {
        pair()
        tap("Phone reminders and haptics")
        tap("Allow phone reminders")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.alerts.buttons["Allow"].firstMatch
        if allow.waitForExistence(timeout: 3) { allow.tap() }
        let applied = app.staticTexts.matching(NSPredicate(format: "label MATCHES '[1-9][0-9]* reminders scheduled on this phone.*'")).firstMatch
        XCTAssertTrue(applied.waitForExistence(timeout: 6))
        app.terminate()
        app.launch()
        tap("Phone reminders and haptics")
        XCTAssertTrue(applied.waitForExistence(timeout: 6))
        tap("Turn off phone reminders")
        XCTAssertTrue(app.staticTexts["Phone reminders are off."].waitForExistence(timeout: 6))
        tap("Close")
        leave()
    }

    func testRecording() {
        pair()
        tap("Friend")
        tap("Test microphone")
        let record = "Hold to talk or tap to record"
        tap(record)
        tap("Stop & review")
        let format = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'M4A / MP4'")).firstMatch
        XCTAssertTrue(format.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Send recording"].exists)
        tap("Discard")
        tap(record)
        tap("Cancel")
        XCTAssertFalse(app.buttons["Discard"].exists)
        let button = app.buttons[record]
        XCTAssertTrue(button.waitForExistence(timeout: 4))
        button.press(forDuration: 1.2)
        tap("Discard")
        tap(record)
        XCTAssertTrue(app.buttons["Stop & review"].waitForExistence(timeout: 4))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.buttons[record].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["Discard"].exists)
        XCTAssertTrue(app.buttons["Get urgent help"].firstMatch.exists)
        XCTAssertTrue(app.textFields["Your message"].firstMatch.isEnabled)
        leave()
    }
}
#endif
