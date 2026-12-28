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
        app.launch()
    }

    func testPairAndResume() {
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
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Start privately"].exists)
        tap("Account & privacy")
        tap("Sign out")
        tap("Confirm sign out")
        XCTAssertTrue(app.buttons["Start privately"].waitForExistence(timeout: 6))
    }
}
#endif
