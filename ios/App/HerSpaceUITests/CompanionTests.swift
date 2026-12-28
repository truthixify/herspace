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

    func testLockedLaunch() {
        pair()
        app.terminate()
        app.launchArguments.append(contentsOf: ["-phoneLockSeconds", "0"])
        app.launch()
        XCTAssertTrue(app.buttons["Unlock HerSpace"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Quick check-in"].exists)
        tap("Get urgent help")
        XCTAssertTrue(app.buttons["Close"].waitForExistence(timeout: 4))
        tap("Close")
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.buttons["Unlock HerSpace"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Account & privacy"].exists)
        app.terminate()
        app.launchArguments = ["-SyntheticMicrophone"]
        app.launch()
        leave()
    }

    func testResumeCareAfterRelaunch() {
        pair()
        tap("Care")
        let choice = app.buttons.matching(NSPredicate(format: "label CONTAINS 'A warm wrap for cramps'")).firstMatch
        XCTAssertTrue(choice.waitForExistence(timeout: 6))
        choice.tap()
        tap("Start timer")
        tap("Pause timer")
        XCTAssertTrue(app.buttons["Resume timer"].waitForExistence(timeout: 6))
        XCUIDevice.shared.press(.home)
        app.terminate()
        app.launch()
        tap("Care")
        tap("Review session")
        tap("Resume timer")
        XCTAssertTrue(app.buttons["Pause timer"].waitForExistence(timeout: 6))
        tap("Finish early")
        tap("Save feedback")
        XCTAssertTrue(app.staticTexts["Session saved"].waitForExistence(timeout: 6))
        tap("Back to Care")
        XCTAssertTrue(app.staticTexts["No rating"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Review session"].exists)
        tap("Review my patterns")
        XCTAssertTrue(app.staticTexts["Your patterns"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["No comparable answers yet."].firstMatch.waitForExistence(timeout: 6))
        tap("Close")
        leave()
    }

    func testPrivateVisitBrief() {
        pair()
        tap("Vault")
        tap("Appointments & checklists")
        tap("Brief without an appointment")
        tap("Write a question")
        let question = app.textFields["Question 1"].firstMatch
        XCTAssertTrue(question.waitForExistence(timeout: 6))
        question.tap()
        question.typeText("How do I track changes?")
        if app.toolbars.buttons["Done"].firstMatch.exists {
            app.toolbars.buttons["Done"].firstMatch.tap()
        }
        tap("Preview one-page brief")
        XCTAssertTrue(app.switches["Enlarge PDF"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.images["Single-page visit brief. Full text follows."].exists)
        app.swipeUp()
        let text = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'How do I track changes?'")).firstMatch
        XCTAssertTrue(text.waitForExistence(timeout: 6))
        tap("Keep privately in Vault")
        XCTAssertTrue(app.buttons["Download one-page PDF"].waitForExistence(timeout: 6))
        tap("Close")
        app.terminate()
        app.launch()
        tap("Vault")
        let saved = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Visit Brief ' AND label CONTAINS '.pdf'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 6))
        saved.tap()
        XCTAssertTrue(text.waitForExistence(timeout: 6))
        tap("Close")
        leave()
    }

    func testProtectedDraft() {
        pair()
        if app.buttons["Use light theme"].exists { tap("Use light theme") }
        XCTAssertTrue(app.buttons["Use evening dark theme"].waitForExistence(timeout: 4))
        app.terminate()
        app.launchArguments.append("-InterruptLogUpload")
        app.launch()
        tap("Quick check-in")
        let symptom = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Cramps'")).firstMatch
        XCTAssertTrue(symptom.waitForExistence(timeout: 5))
        symptom.tap()
        app.swipeUp()
        tap("Save check-in")
        let saved = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Saved on this phone.'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        tap("Done")
        let pending = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '1 pending'")).firstMatch
        XCTAssertTrue(pending.waitForExistence(timeout: 5))
        app.terminate()
        app.launch()
        XCTAssertTrue(pending.waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["Use evening dark theme"].exists)
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(pending.waitForExistence(timeout: 6))
        tap("Account & privacy")
        tap("Sign out")
        XCTAssertTrue(app.buttons["Discard and sign out"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Sync now"].exists)
        tap("Cancel")
        tap("Close")
        app.terminate()
        app.launchArguments = ["-SyntheticMicrophone"]
        app.launch()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["Check-in saved"].firstMatch.waitForExistence(timeout: 6))
        XCTAssertTrue(pending.waitForNonExistence(timeout: 5))
        leave()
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
        let horizon = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Schedule checked through' OR label CONTAINS 'still to schedule'")).firstMatch
        XCTAssertTrue(applied.waitForExistence(timeout: 6))
        XCTAssertTrue(horizon.waitForExistence(timeout: 6))
        app.terminate()
        app.launch()
        tap("Phone reminders and haptics")
        XCTAssertTrue(applied.waitForExistence(timeout: 6))
        XCTAssertTrue(horizon.waitForExistence(timeout: 6))
        tap("Turn off phone reminders")
        XCTAssertTrue(app.staticTexts["Phone reminders are off."].waitForExistence(timeout: 6))
        tap("Close")
        leave()
    }

    func testUrgentGuidanceBeforeUpload() {
        pair()
        app.terminate()
        app.launchArguments.append("-InterruptLogUpload")
        app.launch()
        tap("Quick check-in")
        let symptom = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Chest pain'")).firstMatch
        XCTAssertTrue(symptom.waitForExistence(timeout: 5))
        symptom.tap()
        let title = app.staticTexts["Please get urgent help now"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 2))
        let action = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'emergency services'")).firstMatch
        XCTAssertTrue(action.exists)
        app.swipeUp()
        tap("Save check-in")
        tap("Done")
        let pending = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '1 pending'")).firstMatch
        XCTAssertTrue(pending.waitForExistence(timeout: 5))
        app.terminate()
        app.launch()
        XCTAssertTrue(title.waitForExistence(timeout: 6))
        XCTAssertTrue(pending.exists)
        tap("Care")
        XCTAssertTrue(title.exists)
        XCTAssertTrue(action.exists)
        app.terminate()
        app.launchArguments = ["-SyntheticMicrophone"]
        app.launch()
        XCTAssertTrue(title.waitForExistence(timeout: 6))
        XCTAssertTrue(pending.waitForNonExistence(timeout: 6))
        tap("I’ve read this alert")
        XCTAssertTrue(title.waitForNonExistence(timeout: 6))
        leave()
    }

    func testHandsFreeReview() {
        pair()
        tap("Friend")
        tap("Test microphone")
        tap("Start hands-free")
        XCTAssertTrue(app.buttons["Stop & review"].waitForExistence(timeout: 5))
        tap("Pause hands-free")
        XCTAssertTrue(app.buttons["Discard"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Send recording"].exists)
        tap("Resume hands-free")
        XCTAssertFalse(app.buttons["Stop & review"].exists)
        tap("Discard")
        tap("Record next turn")
        tap("Stop & review")
        XCTAssertTrue(app.buttons["Edit recording"].waitForExistence(timeout: 5))
        tap("End hands-free")
        XCTAssertFalse(app.buttons["Discard"].exists)
        XCTAssertTrue(app.buttons["Start hands-free"].waitForExistence(timeout: 5))
        tap("Start hands-free")
        XCTAssertTrue(app.buttons["Stop & review"].waitForExistence(timeout: 5))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.buttons["Start hands-free"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Stop & review"].exists)
        XCTAssertFalse(app.buttons["Discard"].exists)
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

#if targetEnvironment(simulator) && !DEBUG
final class PersonalEntryTests: XCTestCase {
    @available(iOS 17.0, *)
    func testAccessibleEntryAfterBackgroundAndRotation() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        let device = XCUIDevice.shared
        device.orientation = .portrait
        defer { device.orientation = .portrait }
        app.launch()
        let reason = app.buttons["Why can’t I sign in?"].firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 10))
        try app.performAccessibilityAudit()
        let help = app.buttons["Get urgent help"].firstMatch
        XCTAssertTrue(help.isHittable)
        help.tap()
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        try app.performAccessibilityAudit()
        device.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        app.activate()
        XCTAssertTrue(close.waitForExistence(timeout: 7))
        device.orientation = .landscapeLeft
        XCTAssertTrue(close.isHittable)
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 4))
        XCTAssertTrue(help.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Quick check-in"].exists)
        XCTAssertFalse(app.buttons["Explore a sample"].exists)
    }

    func testUnconfiguredInstallExplainsSignInAndKeepsHelpAvailable() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let reason = app.buttons["Why can’t I sign in?"].firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Check availability"].exists)
        XCTAssertFalse(app.buttons["Start privately"].exists)
        XCTAssertFalse(app.buttons["Quick check-in"].exists)
        XCTAssertFalse(app.buttons["Explore a sample"].exists)
        reason.tap()
        let explanation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'no sign-in service connected'")).firstMatch
        XCTAssertTrue(explanation.waitForExistence(timeout: 4))
        app.buttons["Got it"].firstMatch.tap()
        XCTAssertTrue(explanation.waitForNonExistence(timeout: 4))
        let help = app.buttons["Get urgent help"].firstMatch
        XCTAssertTrue(help.waitForExistence(timeout: 4))
        help.tap()
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 4))
        close.tap()
        XCTAssertTrue(reason.waitForExistence(timeout: 4))
    }
}
#endif

#if targetEnvironment(simulator) && !DEBUG
final class ConnectedEntryTests: XCTestCase {
    func testHostedSignInFromInstalledRelease() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let start = app.buttons["Start privately"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 18))
        XCTAssertTrue(start.isHittable)
        start.tap()
        let browser = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(browser.wait(for: .runningForeground, timeout: 14))
        let form = browser.webViews.firstMatch
        XCTAssertTrue(form.waitForExistence(timeout: 15))
        XCTAssertTrue(form.textFields.firstMatch.waitForExistence(timeout: 15))
        let email = form.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS[c] 'email' OR placeholderValue CONTAINS[c] 'email'")
        ).firstMatch
        XCTAssertTrue(email.waitForExistence(timeout: 5))
    }
}
#endif
