import UIKit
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
        if !name.contains("testDeclineMicrophone") {
            app.launchArguments.append("-SyntheticMicrophone")
        }
        if name.contains("testDeliveredPeriodNotice") || name.contains("testDeliveredReminderActions") {
            app.launchArguments.append("-InspectSimulatorNotices")
        }
        app.launch()
    }

    private func requireSignedOut() {
        let entry = app.buttons.matching(NSPredicate(
            format: "label IN %@", ["Start privately", "Account & privacy"]
        )).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 6))
        if entry.label == "Account & privacy" { leave() }
    }

    private func pair() {
        requireSignedOut()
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

    private func expectAppearance(_ appearance: XCUIDevice.Appearance, capture name: String? = nil) {
        let visible = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let image = self.app.screenshot().image.cgImage else { return false }
            var pixels = [UInt8](repeating: 0, count: 32 * 32 * 4)
            return pixels.withUnsafeMutableBytes { bytes -> Bool in
                guard let bitmap = CGContext(data: bytes.baseAddress, width: 32, height: 32,
                                              bitsPerComponent: 8, bytesPerRow: 128,
                                              space: CGColorSpaceCreateDeviceRGB(),
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
                else { return false }
                bitmap.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
                let background = stride(from: 0, to: bytes.count, by: 4).filter { index in
                    let red = Int(bytes[index])
                    let green = Int(bytes[index + 1])
                    let blue = Int(bytes[index + 2])
                    if appearance == .dark {
                        return (12...50).contains(red) && green < 46 && blue < 43 && red >= blue
                    }
                    return red > 221 && green > 215 && blue > 208 && red >= blue
                }
                return background.count > 512
            }
        }, object: nil)
        if XCTWaiter.wait(for: [visible], timeout: 5) != .completed {
            add(XCTAttachment(screenshot: app.screenshot()))
            XCTFail("The installed app did not adopt the device appearance \(appearance)")
            return
        }
        XCTAssertFalse(app.buttons["Use light theme"].exists)
        XCTAssertFalse(app.buttons["Use evening dark theme"].exists)
        if let name {
            let evidence = XCTAttachment(screenshot: app.screenshot())
            evidence.name = name
            evidence.lifetime = .keepAlways
            add(evidence)
        }
    }

    // WebKit exposes aria-haspopup="dialog" as an Other element on some iOS versions.
    private var reminderControls: XCUIElementQuery {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Phone reminders and haptics'"))
    }

    private func openPhoneSettings() {
        let bell = reminderControls.firstMatch
        XCTAssertTrue(bell.waitForExistence(timeout: 6))
        XCTAssertEqual(reminderControls.count, 1)
        XCTAssertTrue(bell.isHittable)
        bell.tap()
    }

    private func checkTodayBell() {
        let bell = reminderControls.firstMatch
        func onToday() {
            XCTAssertTrue(bell.waitForExistence(timeout: 5))
            XCTAssertEqual(reminderControls.count, 1)
            XCTAssertTrue(bell.isHittable)
            XCTAssertGreaterThan(bell.frame.minY, app.buttons["Account & privacy"].frame.maxY)
        }
        onToday()
        tap("Homegirl")
        XCTAssertTrue(app.textFields["Your message"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(bell.exists)
        tap("Care")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'A warm wrap for cramps'"))
            .firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(bell.exists)
        tap("Vault")
        XCTAssertTrue(app.buttons["Add a private report"].waitForExistence(timeout: 5))
        XCTAssertFalse(bell.exists)
        tap("Account & privacy")
        tap("Devices")
        XCTAssertTrue(app.buttons["Refresh devices"].waitForExistence(timeout: 5))
        XCTAssertFalse(bell.exists)
        tap("Close")
        tap("Today")
        onToday()
    }

    func testDeviceAppearanceAndHelp() {
        let device = XCUIDevice.shared
        let original = device.appearance
        defer { device.appearance = original }
        requireSignedOut()
        app.terminate()
        device.appearance = .dark
        app.launch()
        XCTAssertTrue(app.buttons["Start privately"].waitForExistence(timeout: 6))
        let help = app.buttons["Get urgent help"].firstMatch
        XCTAssertFalse(help.exists)
        XCTAssertEqual(app.buttons.matching(identifier: "Get urgent help").count, 0)
        XCTAssertEqual(reminderControls.count, 0)
        expectAppearance(.dark, capture: "Signed out dark")
        device.appearance = .light
        expectAppearance(.light, capture: "Signed out light")
        XCTAssertFalse(help.exists)
        pair()
        XCTAssertEqual(app.buttons.matching(identifier: "Get urgent help").count, 1)
        XCTAssertTrue(help.isHittable)
        XCTAssertLessThan(app.buttons["Account & privacy"].frame.maxY, help.frame.minY)
        checkTodayBell()
        expectAppearance(.light, capture: "Signed in light")
        device.appearance = .dark
        expectAppearance(.dark, capture: "Signed in dark")
        tap("Get urgent help")
        tap("Close")
        openPhoneSettings()
        let haptics = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label IN %@", ["Turn on haptics", "Turn off haptics"])).firstMatch
        guard haptics.waitForExistence(timeout: 5) else {
            add(XCTAttachment(screenshot: app.screenshot()))
            return XCTFail("Haptics unavailable after opening phone settings")
        }
        let initial = haptics.label
        let changed = initial == "Turn on haptics" ? "Turn off haptics" : "Turn on haptics"
        haptics.tap()
        XCTAssertTrue(app.descendants(matching: .any)[changed].waitForExistence(timeout: 5))
        haptics.tap()
        XCTAssertTrue(app.descendants(matching: .any)[initial].waitForExistence(timeout: 5))
        tap("Close")
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        expectAppearance(.dark)
        checkTodayBell()
        openPhoneSettings()
        XCTAssertTrue(haptics.waitForExistence(timeout: 5))
        tap("Close")
        device.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        device.appearance = .light
        app.activate()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        expectAppearance(.light)
        XCTAssertEqual(reminderControls.count, 1)
        leave()
        XCTAssertEqual(reminderControls.count, 0)
    }

    func testLockedLaunch() {
        let device = XCUIDevice.shared
        let original = device.appearance
        defer { device.appearance = original }
        pair()
        app.terminate()
        app.launchArguments.append(contentsOf: ["-phoneLockSeconds", "0"])
        app.launch()
        XCTAssertTrue(app.buttons["Unlock HerSpace"].waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Quick check-in"].exists)
        XCTAssertFalse(app.buttons["Get urgent help"].exists)
        device.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        let changed: XCUIDevice.Appearance = original == .dark ? .light : .dark
        device.appearance = changed
        app.activate()
        XCTAssertTrue(app.buttons["Unlock HerSpace"].waitForExistence(timeout: 6))
        expectAppearance(changed)
        XCTAssertFalse(app.buttons["Get urgent help"].firstMatch.exists)
        XCTAssertEqual(reminderControls.count, 0)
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

    func testPauseEstimateFromAnotherDevice() {
        pair()
        tap("Homegirl")
        let estimate = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Your next period is estimated for'")).firstMatch
        XCTAssertTrue(estimate.waitForExistence(timeout: 6))
        tap("Today")
        tap("Quick check-in")
        let field = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Pregnancy context for this check-in' OR value == 'Leave blank'")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        let uncertain = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Not sure if I’m pregnant'")).firstMatch
        XCTAssertTrue(uncertain.waitForExistence(timeout: 4))
        uncertain.tap()
        tap("Save check-in")
        tap("Done")
        let paused = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Estimates paused'")).firstMatch
        XCTAssertTrue(paused.waitForExistence(timeout: 6))
        tap("Homegirl")
        let previous = app.buttons["View saved message in History"].firstMatch
        XCTAssertTrue(previous.waitForExistence(timeout: 6))
        XCTAssertFalse(estimate.exists)
        previous.tap()
        XCTAssertTrue(estimate.waitForExistence(timeout: 6))
        tap("Close")
        leave()
    }

    func testCheckInSeparatesPregnancyContext() {
        pair()
        tap("Quick check-in")
        let field = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Pregnancy context for this check-in' OR value == 'Leave blank'")).firstMatch
        let movement = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == 'Reduced fetal movement'")).firstMatch
        func chooseContext(_ label: String) {
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            field.tap()
            let option = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
            XCTAssertTrue(option.waitForExistence(timeout: 4))
            option.tap()
        }
        chooseContext("Pregnant in the past year, not currently")
        let vision = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Vision changes'")).firstMatch
        XCTAssertTrue(vision.waitForExistence(timeout: 5))
        XCTAssertFalse(movement.exists)
        chooseContext("Pregnant now")
        XCTAssertTrue(movement.waitForExistence(timeout: 5))
        chooseContext("Not sure if I’m pregnant")
        XCTAssertTrue(movement.waitForNonExistence(timeout: 4))
        let spotting = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Spotting'")).firstMatch
        XCTAssertTrue(spotting.waitForExistence(timeout: 5))
        spotting.tap()
        XCTAssertTrue(app.staticTexts["Please get urgent help now"].firstMatch.waitForExistence(timeout: 2))
        tap("Close")
        tap("I’ve read this alert")
        XCTAssertTrue(app.buttons["Resume check-in"].waitForExistence(timeout: 4))
        tap("Account & privacy")
        tap("Sign out")
        tap("Discard and sign out")
        XCTAssertTrue(app.buttons["Start privately"].waitForExistence(timeout: 6))
    }

    func testResumeAndDiscardUnsubmittedCheckIn() {
        pair()
        tap("Quick check-in")
        tap("Record no pain")
        tap("Close")
        XCTAssertTrue(app.buttons["Resume check-in"].waitForExistence(timeout: 5))
        XCUIDevice.shared.press(.home)
        app.activate()
        tap("Resume check-in")
        XCTAssertTrue(app.buttons["Clear pain rating"].waitForExistence(timeout: 5))
        tap("Discard unsaved check-in")
        tap("Keep editing")
        XCTAssertTrue(app.buttons["Clear pain rating"].waitForExistence(timeout: 5))
        tap("Discard unsaved check-in")
        tap("Discard answers")
        tap("Quick check-in")
        XCTAssertTrue(app.buttons["Record no pain"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Discard unsaved check-in"].exists)
        tap("Close")
        leave()
    }

    func testUrgentNoteWithoutPregnancyTracking() {
        pair()
        tap("Quick check-in")
        XCTAssertFalse(app.staticTexts["Reduced fetal movement"].exists)
        let notes = app.textViews["Notes"].firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 5))
        notes.tap()
        notes.typeText("My pregnancy test was positive and I am spotting.")
        let dismissKeyboard = app.toolbars.buttons["Done"].firstMatch
        if dismissKeyboard.exists { dismissKeyboard.tap() }
        tap("Save check-in")
        let warning = app.staticTexts["Please get urgent help now"].firstMatch
        XCTAssertTrue(warning.waitForExistence(timeout: 3))
        let guidance = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'maternity unit immediately'")).firstMatch
        XCTAssertTrue(guidance.waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["Use this check-in in a visit brief"].exists)
        tap("Done")
        app.terminate()
        app.launch()
        XCTAssertTrue(warning.waitForExistence(timeout: 6))
        XCTAssertTrue(guidance.waitForExistence(timeout: 4))
        tap("I’ve read this alert")
        XCTAssertTrue(warning.waitForNonExistence(timeout: 5))
        tap("Quick check-in")
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Pregnancy context for this check-in' OR value == 'Leave blank'")).firstMatch.waitForExistence(timeout: 4))
        XCTAssertFalse(app.staticTexts["Reduced fetal movement"].exists)
        tap("Close")
        leave()
    }

    func testCyclePauseSurvivesRelaunchUntilExplicitResume() {
        func named(_ label: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        }
        pair()
        tap("Quick check-in")
        let calm = named("Calm")
        XCTAssertTrue(calm.waitForExistence(timeout: 4))
        calm.tap()
        let field = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Pregnancy context for this check-in' OR value == 'Leave blank'")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        let uncertain = named("Not sure if I’m pregnant")
        XCTAssertTrue(uncertain.waitForExistence(timeout: 4))
        uncertain.tap()
        XCTAssertFalse(named("Reduced fetal movement").exists)
        tap("Save check-in")
        XCTAssertTrue(app.buttons["Use this check-in in a visit brief"].waitForExistence(timeout: 6))
        tap("Done")
        let held = named("Estimates paused")
        XCTAssertTrue(held.waitForExistence(timeout: 6))
        app.terminate()
        app.launch()
        XCTAssertTrue(held.waitForExistence(timeout: 6))
        tap("Vault")
        tap("Your preferences")
        let resume = named("Resume cycle estimates and any enabled period reminders")
        let length = named("Cycle length (days)")
        XCTAssertTrue(resume.waitForExistence(timeout: 6))
        XCTAssertFalse(length.exists)
        tap("Save preferences")
        tap("Today")
        XCTAssertTrue(held.waitForExistence(timeout: 6))
        tap("Vault")
        tap("Your preferences")
        XCTAssertTrue(resume.waitForExistence(timeout: 6))
        resume.tap()
        XCTAssertTrue(length.waitForExistence(timeout: 5))
        tap("Save preferences")
        tap("Today")
        XCTAssertTrue(named("Add your dates").waitForExistence(timeout: 6))
        XCTAssertFalse(held.exists)
        leave()
    }

    func testFriendWaitsForThePendingScreenAfterRestart() {
        func matching(_ text: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
        }
        pair()
        app.terminate()
        app.launchArguments.append("-InterruptLogUpload")
        app.launch()
        tap("Quick check-in")
        let field = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Pregnancy context for this check-in' OR value == 'Leave blank'")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        let uncertain = matching("Not sure if I’m pregnant")
        XCTAssertTrue(uncertain.waitForExistence(timeout: 4))
        uncertain.tap()
        tap("Save check-in")
        XCTAssertTrue(matching("Saved on this phone.").waitForExistence(timeout: 6))
        tap("Done")
        let pending = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '1 pending'")).firstMatch
        XCTAssertTrue(pending.waitForExistence(timeout: 6))
        app.terminate()
        app.launch()
        XCTAssertTrue(pending.waitForExistence(timeout: 6))
        XCTAssertTrue(matching("Estimates paused").waitForExistence(timeout: 6))
        pending.tap()
        XCTAssertTrue(uncertain.waitForExistence(timeout: 5))
        tap("Close")
        tap("Homegirl")
        let waiting = matching("Waiting for your check-in to sync")
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        let message = app.textFields["Your message"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        message.tap()
        message.typeText("I am spotting")
        let keyboard = app.toolbars.buttons["Done"].firstMatch
        if keyboard.exists { keyboard.tap() }
        let warning = matching("Please get urgent help now")
        XCTAssertTrue(warning.waitForExistence(timeout: 3))
        let send = app.buttons["Send message"].firstMatch
        XCTAssertTrue(send.exists)
        XCTAssertFalse(send.isEnabled)
        tap("I’ve read this alert")
        XCTAssertTrue(waiting.waitForExistence(timeout: 4))
        tap("Today")
        tap("Homegirl")
        XCTAssertEqual(message.value as? String, "I am spotting")
        XCTAssertFalse(send.isEnabled)
        app.terminate()
        app.launchArguments = ["-SyntheticMicrophone"]
        app.launch()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        XCTAssertTrue(pending.waitForNonExistence(timeout: 6))
        XCTAssertTrue(matching("Estimates paused").waitForExistence(timeout: 5))
        tap("Homegirl")
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        XCTAssertFalse(waiting.exists)
        message.tap()
        message.typeText("When is my next period?")
        if keyboard.exists { keyboard.tap() }
        XCTAssertTrue(send.isEnabled)
        send.tap()
        XCTAssertTrue(matching("Period and fertility estimates are paused").waitForExistence(timeout: 6))
        leave()
    }

    func testBriefFromSyncedCheckIn() {
        pair()
        tap("Quick check-in")
        let symptom = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Cramps'")).firstMatch
        XCTAssertTrue(symptom.waitForExistence(timeout: 5))
        symptom.tap()
        tap("Save check-in")
        tap("Use this check-in in a visit brief")
        let selected = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '1 chosen'")).firstMatch
        XCTAssertTrue(selected.waitForExistence(timeout: 6))
        tap("Preview one-page brief")
        XCTAssertTrue(app.images["Single-page visit brief. Full text follows."].waitForExistence(timeout: 6))
        app.swipeUp()
        let text = app.staticTexts.matching(NSPredicate(format: "label CONTAINS ' · cramps'")).firstMatch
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

    func testCorrectCheckInFromAnotherDevice() {
        pair()
        tap("Vault")
        let saved = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Visit Brief ' AND label CONTAINS '.pdf'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 6))
        saved.tap()
        let pain = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Pain 0/10'")).firstMatch
        XCTAssertTrue(pain.waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["Download one-page PDF"].waitForExistence(timeout: 6))
        tap("Close")
        tap("Today")
        tap("History")
        let original = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Reported' AND label CONTAINS 'pain 0/10'")).firstMatch
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        original.tap()
        tap("Edit entry")
        let energy = app.textFields["Energy out of 5"].firstMatch
        XCTAssertTrue(energy.waitForExistence(timeout: 6))
        energy.tap()
        energy.typeText("3")
        let done = app.toolbars.buttons["Done"].firstMatch
        if done.exists { done.tap() }
        tap("Review changes")
        tap("Save correction")
        let corrected = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Correction saved.'")).firstMatch
        XCTAssertTrue(corrected.waitForExistence(timeout: 6))
        tap("Close")
        tap("Vault")
        saved.tap()
        let outdated = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'This brief is out of date.'")).firstMatch
        XCTAssertTrue(outdated.waitForExistence(timeout: 6))
        XCTAssertTrue(pain.waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Download one-page PDF"].exists)
        tap("Close")
        leave()
    }

    func testRemoveCorrectedCheckInFromAnotherDevice() {
        pair()
        tap("History")
        let corrected = app.buttons.matching(NSPredicate(format: "label CONTAINS 'energy 3/5' AND label CONTAINS 'pain 0/10'")).firstMatch
        XCTAssertTrue(corrected.waitForExistence(timeout: 6))
        corrected.tap()
        tap("Remove entry")
        tap("Confirm entry removal")
        let notice = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Entry removed.'")).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 6))
        tap("Close")
        tap("Vault")
        let saved = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Visit Brief ' AND label CONTAINS '.pdf'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 6))
        saved.tap()
        XCTAssertTrue(app.staticTexts["A source was removed. Prepare a new brief."].waitForExistence(timeout: 6))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Pain 0/10'")).firstMatch.exists)
        XCTAssertFalse(app.buttons["Download one-page PDF"].exists)
        tap("Close")
        leave()
    }

    func testPickAndReopenPrivateReport() {
        pair()
        tap("Vault")
        tap("Add a private report")
        let picker = app.navigationBars["FullDocumentManagerViewControllerNavigationBar"].firstMatch
        func chooseFile() {
            tap("Choose a file")
            let file = app.buttons.matching(NSPredicate(format: "label IN {'Choose File', 'Choose Files'}")).firstMatch
            if file.waitForExistence(timeout: 1) { file.tap() }
            XCTAssertTrue(picker.waitForExistence(timeout: 6))
        }
        chooseFile()
        // The modal toolbar changes during presentation. Prefer the actual Files button over its placeholder.
        let button = app.buttons["Cancel"].firstMatch
        let cancel = button.waitForExistence(timeout: 3) ? button : app.otherElements["Cancel"].firstMatch
        XCTAssertTrue(cancel.isHittable)
        cancel.tap()
        XCTAssertTrue(picker.waitForNonExistence(timeout: 6))
        XCTAssertTrue(app.buttons["Choose a file"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Keep in my private space"].exists)
        chooseFile()
        let local = app.otherElements.matching(NSPredicate(
            format: "identifier BEGINSWITH 'DOC.browsingRoot Source: com.apple.FileProvider.LocalStorage,'"
        )).firstMatch
        if !local.waitForExistence(timeout: 2) {
            let browse = app.buttons["Browse"].firstMatch
            if browse.exists { browse.tap() }
            let device = app.descendants(matching: .any).matching(NSPredicate(
                format: "label IN {'On My iPad', 'On My iPhone'}"
            )).firstMatch
            if device.waitForExistence(timeout: 3) { device.tap() }
        }
        XCTAssertTrue(local.waitForExistence(timeout: 5))
        let folder = app.cells.matching(NSPredicate(
            format: "label BEGINSWITH 'HerSpace report check '"
        )).firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 6))
        let title = folder.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'HerSpace report check '")).firstMatch.label
        folder.tap()
        let target = app.otherElements["DOC.browsingRoot Source: com.apple.FileProvider.LocalStorage, Title: " + title]
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        let source = app.cells.matching(NSPredicate(format: "label BEGINSWITH 'Report'")).firstMatch
        XCTAssertTrue(source.waitForExistence(timeout: 5))
        source.tap()
        let open = app.buttons["Open"].firstMatch
        if open.exists && open.isEnabled { open.tap() }
        XCTAssertTrue(app.staticTexts["Report.pdf"].waitForExistence(timeout: 6))
        tap("Keep in my private space")
        let date = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Mar 12, 2026'")).firstMatch
        XCTAssertTrue(date.waitForExistence(timeout: 6))
        let original = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Visit preparation'")).firstMatch
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        tap("Close")
        let saved = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Report.pdf'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 6))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Quick check-in"].waitForExistence(timeout: 6))
        tap("Vault")
        XCTAssertTrue(saved.waitForExistence(timeout: 6))
        saved.tap()
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        func reveal(_ item: XCUIElement) {
            let area = app.frame
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            for _ in 0..<5 {
                let position = item.frame.midY / area.height
                if position > 0.23 && position < 0.81 && item.isHittable { return }
                let shift = max(-0.29, min(0.29, 0.5 - position))
                let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5 + shift))
                start.press(forDuration: 0.08, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.1)
            }
            XCTAssertTrue(item.isHittable)
        }
        func decide(_ name: String, _ choice: String) {
            let picker = app.descendants(matching: .any).matching(NSPredicate(
                format: "label == %@ AND value == 'Choose one'", "Decision for " + name
            )).firstMatch
            XCTAssertTrue(picker.waitForExistence(timeout: 6), name)
            reveal(picker)
            picker.tap()
            let item = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", choice)).firstMatch
            if !item.waitForExistence(timeout: 4) {
                add(XCTAttachment(screenshot: app.screenshot()))
                XCTFail(choice)
                return
            }
            item.tap()
        }
        decide("Hemoglobin", "Exclude this result")
        decide("TSH", "Include as shown")
        decide("Ferritin", "Correct and include")
        let value = app.textFields["Value"].firstMatch
        XCTAssertTrue(value.waitForExistence(timeout: 5))
        XCTAssertEqual(value.value as? String, "19.2")
        reveal(value)
        value.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).tap()
        value.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "19.2".count))
        XCTAssertEqual(value.value as? String ?? "", "")
        value.typeText("21.6")
        XCTAssertEqual(value.value as? String, "21.6")
        if app.toolbars.buttons["Done"].firstMatch.exists { app.toolbars.buttons["Done"].firstMatch.tap() }
        reveal(app.buttons["Save review"].firstMatch)
        tap("Save review")
        XCTAssertTrue(app.staticTexts["Review saved. 2 results included."].waitForExistence(timeout: 6))
        let prepare = app.buttons["Choose results for a visit brief"].firstMatch
        XCTAssertTrue(prepare.waitForExistence(timeout: 6))
        reveal(prepare)
        prepare.tap()
        let none = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '0 chosen'")).firstMatch
        if !none.waitForExistence(timeout: 6) {
            add(XCTAttachment(screenshot: app.screenshot()))
            let controls = ["Choose results for a visit brief", "Preview one-page brief", "Save review", "Retry", "Close"]
            XCTFail("After choosing results, available actions: \(controls.filter { app.buttons[$0].firstMatch.exists })")
            return
        }
        let results = app.descendants(matching: .any)
        let corrected = results.matching(NSPredicate(format: "label CONTAINS 'Ferritin 21.6'")).firstMatch
        XCTAssertTrue(corrected.waitForExistence(timeout: 6))
        XCTAssertTrue(results.matching(NSPredicate(format: "label CONTAINS 'TSH 1.29'")).firstMatch.exists)
        XCTAssertFalse(results.matching(NSPredicate(format: "label CONTAINS 'Hemoglobin'")).firstMatch.exists)
        reveal(corrected)
        corrected.tap()
        XCTAssertTrue(results.matching(NSPredicate(format: "label CONTAINS '1 chosen'")).firstMatch.waitForExistence(timeout: 6))
        tap("Preview one-page brief")
        XCTAssertTrue(app.images["Single-page visit brief. Full text follows."].waitForExistence(timeout: 6))
        app.swipeUp()
        let result = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Ferritin 21.6'")).firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 6))
        tap("Keep privately in Vault")
        XCTAssertTrue(app.buttons["Download one-page PDF"].waitForExistence(timeout: 6))
        tap("Close")
        leave()
    }

    func testExportReviewedBriefToLocalFiles() {
        pair()
        tap("Quick check-in")
        tap("Record no pain")
        tap("Save check-in")
        tap("Use this check-in in a visit brief")
        tap("Preview one-page brief")
        XCTAssertTrue(app.images["Single-page visit brief. Full text follows."].waitForExistence(timeout: 6))
        app.swipeUp()
        let entry = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Pain 0/10'")).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 6))
        tap("Keep privately in Vault")
        tap("Download one-page PDF")
        let save = app.buttons["Save"].firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 6))
        let picker = app.navigationBars["FullDocumentManagerViewControllerNavigationBar"].firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        let cancel = app.navigationBars.buttons["Cancel"].firstMatch
        if cancel.exists {
            cancel.tap()
        } else {
            picker.swipeDown(velocity: .fast)
        }
        XCTAssertTrue(app.staticTexts["Save cancelled. No copy was confirmed."].waitForExistence(timeout: 6))
        tap("Download one-page PDF")
        XCTAssertTrue(save.waitForExistence(timeout: 6))
        let local = app.otherElements.matching(NSPredicate(
            format: "identifier BEGINSWITH 'DOC.browsingRoot Source: com.apple.FileProvider.LocalStorage,'"
        )).firstMatch
        XCTAssertTrue(local.waitForExistence(timeout: 5))
        let folder = app.cells.matching(NSPredicate(
            format: "label BEGINSWITH 'HerSpace local copy check '"
        )).firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 6), "Choose the dedicated simulator’s local test folder.")
        let title = folder.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'HerSpace local copy check '")).firstMatch.label
        folder.tap()
        let target = app.otherElements["DOC.browsingRoot Source: com.apple.FileProvider.LocalStorage, Title: " + title]
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        save.tap()
        XCTAssertTrue(app.staticTexts["Saved a copy to the location you chose."].waitForExistence(timeout: 6))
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
        let appearance = XCUIDevice.shared.appearance
        expectAppearance(appearance)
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
        expectAppearance(appearance)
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

    private func named(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
    }

    private func openDeliveredReminders() {
        pair()
        openPhoneSettings()
        tap("Allow phone reminders")
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Allow"].firstMatch
        if allow.waitForExistence(timeout: 3) { allow.tap() }
        XCTAssertTrue(named("reminders scheduled on this phone").waitForExistence(timeout: 6))
        tap("Close")
        let original = named("Visible local notices 1 with original")
        let both = named("Visible local notices 2 with original")
        XCTAssertTrue(original.waitForExistence(timeout: 25))
        let observedBoth = both.waitForExistence(timeout: 10)
        XCTAssertTrue(observedBoth, named("Visible local notices").label)
    }

    func testDeliveredReminderActions() {
        openDeliveredReminders()
        // The live scheduler processes elapsed requests on its one-minute interval.
        XCTAssertTrue(app.buttons["Snooze for 30 minutes"].waitForExistence(timeout: 60))
        tap("Snooze for 30 minutes")
        XCTAssertTrue(named("Visible local notices 1").waitForExistence(timeout: 6))
        tap("Mark as done")
        XCTAssertTrue(named("Visible local notices 0").waitForExistence(timeout: 6))
        openPhoneSettings()
        tap("Turn off phone reminders")
        tap("Close")
        leave()
    }

    func testDeliveredPeriodNotice() {
        openDeliveredReminders()
        let original = named("Visible local notices 1 with original")
        let both = named("Visible local notices 2 with original")
        tap("Quick check-in")
        named("Calm").tap()
        let field = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH 'Pregnancy context for this check-in' OR value == 'Leave blank'")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        named("Not sure if I’m pregnant").tap()
        tap("Save check-in")
        tap("Done")
        XCTAssertTrue(named("Estimates paused").waitForExistence(timeout: 6))
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertFalse(both.exists)
        openPhoneSettings()
        tap("Turn off phone reminders")
        tap("Close")
        XCTAssertTrue(named("Visible local notices 0").waitForExistence(timeout: 6))
        leave()
    }

    func testPhoneReminders() {
        pair()
        openPhoneSettings()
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
        openPhoneSettings()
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

    func testDeclineMicrophone() {
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let refusal = system.alerts.buttons.matching(NSPredicate(
            format: "label == %@ OR label == %@", "Don’t Allow", "Don't Allow"
        )).firstMatch
        pair()
        tap("Homegirl")
        tap("Test microphone")
        tap("Hold to talk or tap to record")
        XCTAssertTrue(refusal.waitForExistence(timeout: 6))
        refusal.tap()
        let unavailable = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Microphone unavailable'")).firstMatch
        XCTAssertTrue(unavailable.waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["Stop & review"].exists)
        XCTAssertFalse(app.buttons["Send recording"].exists)
        XCTAssertTrue(app.buttons["Get urgent help"].firstMatch.exists)
        XCTAssertTrue(app.textFields["Your message"].firstMatch.isEnabled)
        leave()
    }

    func testHandsFreeReview() {
        pair()
        tap("Homegirl")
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
        tap("Homegirl")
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
final class BundledStartupTests: XCTestCase {
    @MainActor func testColdLaunchToEntryWithoutHelp() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let help = app.buttons["Get urgent help"].firstMatch
        let unconfigured = app.buttons["Why can’t I sign in?"].firstMatch
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        func installedIcon() -> XCUIElement? {
            home.icons.matching(identifier: "HerSpace").allElementsBoundByIndex.first {
                $0.isHittable && $0.frame.midY < home.frame.maxY * 0.9
            }
        }
        func hasEntryWithoutHelp() -> Bool {
            guard let screen = try? app.snapshot() else { return false }
            var stack = [screen]
            var entry: CGRect?
            while let element = stack.popLast() {
                if element.elementType == .button {
                    if element.label == "Why can’t I sign in?" { entry = element.frame }
                    XCTAssertNotEqual(element.label, "Get urgent help")
                }
                stack.append(contentsOf: element.children.reversed())
            }
            guard let frame = entry else { return false }
            return !frame.isEmpty && screen.frame.contains(frame)
        }
        XCUIDevice.shared.press(.home)
        var samples: [Int] = []
        var failures = 0
        for _ in 0..<20 {
            if app.state == .runningForeground || !home.icons.firstMatch.exists {
                XCUIDevice.shared.press(.home)
            }
            app.terminate()
            XCTAssertTrue(app.wait(for: .notRunning, timeout: 5))
            // iPad can also show a changing recent-app shortcut in the Dock.
            for _ in 0..<3 where installedIcon() == nil { home.swipeLeft() }
            guard let icon = installedIcon() else {
                return XCTFail("Could not locate a launchable app icon after \(samples.count) trials")
            }
            let start = DispatchTime.now().uptimeNanoseconds
            icon.tap()
            let deadline = start + 8_000_000_000
            let afterTap = DispatchTime.now().uptimeNanoseconds
            var ready = false
            // Direct state reads can stay on the terminated process after a SpringBoard launch.
            if afterTap < deadline, app.wait(for: .runningForeground, timeout: Double(deadline - afterTap) / 1e9) {
                while !ready && DispatchTime.now().uptimeNanoseconds < deadline {
                    ready = hasEntryWithoutHelp() && unconfigured.isHittable && app.state == .runningForeground
                }
            }
            let elapsed = DispatchTime.now().uptimeNanoseconds - start
            if !ready { failures += 1 }
            let milliseconds = Int((elapsed + 999_999) / 1_000_000)
            samples.append(milliseconds)
            print("HerSpace launch \(samples.count) ms=\(milliseconds) ready=\(ready)")
            if ready {
                XCTAssertTrue(unconfigured.exists)
                XCTAssertFalse(help.exists)
                let frame = unconfigured.frame
                XCTAssertFalse(frame.isEmpty)
                XCTAssertTrue(app.frame.contains(frame))
                XCTAssertTrue(unconfigured.isHittable)
                unconfigured.tap()
                XCTAssertTrue(app.buttons["Close"].firstMatch.waitForExistence(timeout: 4))
            }
        }
        let sorted = samples.sorted()
        print("HerSpace Home tap to hittable entry including test driver ms=\(samples) p95=\(sorted[18]) failures=\(failures) overBudget=\(samples.filter { $0 > 2000 }.count)")
        XCTAssertEqual(failures, 0)
        XCTAssertLessThanOrEqual(sorted[18], 2000)
    }
}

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
        XCTAssertFalse(help.exists)
        reason.tap()
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        try app.performAccessibilityAudit()
        device.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        app.activate()
        XCTAssertTrue(close.waitForExistence(timeout: 7))
        let portraitClose = close.frame
        device.orientation = .landscapeLeft
        let layout = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let frame = app.frame
            return frame.width > frame.height && close.exists && close.frame != portraitClose
                && frame.contains(close.frame) && close.isHittable
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [layout], timeout: 5), .completed)
        XCTAssertTrue(close.isHittable)
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 4))
        XCTAssertTrue(reason.waitForExistence(timeout: 5))
        XCTAssertFalse(help.exists)
        XCTAssertFalse(app.buttons["Quick check-in"].exists)
        XCTAssertFalse(app.buttons["Explore a sample"].exists)
    }

    func testUnconfiguredInstallExplainsSignInWithoutTabActions() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let reason = app.buttons["Why can’t I sign in?"].firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Check availability"].exists)
        XCTAssertFalse(app.buttons["Sign in"].exists)
        XCTAssertFalse(app.buttons["Start privately"].exists)
        XCTAssertFalse(app.buttons["Quick check-in"].exists)
        XCTAssertFalse(app.buttons["Explore a sample"].exists)
        reason.tap()
        let explanation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'no sign-in service connected'")).firstMatch
        XCTAssertTrue(explanation.waitForExistence(timeout: 4))
        app.buttons["Got it"].firstMatch.tap()
        XCTAssertTrue(explanation.waitForNonExistence(timeout: 4))
        XCTAssertFalse(app.buttons["Get urgent help"].exists)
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
        let start = app.buttons["Sign in"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 18))
        XCTAssertTrue(start.isHittable)
        XCTAssertEqual(app.buttons.matching(identifier: "Sign in").count, 1)
        XCTAssertFalse(app.buttons["Continue with Email"].exists)
        XCTAssertFalse(app.buttons["Continue with Google"].exists)
        XCTAssertFalse(app.buttons["Continue with Apple"].exists)
        XCTAssertFalse(app.buttons["Get urgent help"].exists)
        let support = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Access and support'")).firstMatch
        XCTAssertFalse(support.exists)
        XCTAssertFalse(app.buttons["Check removal status"].exists)
        start.tap()
        let browser = app
        let form = browser.webViews.containing(.textField, identifier: nil).firstMatch
        XCTAssertTrue(form.waitForExistence(timeout: 15))
        XCTAssertTrue(form.textFields.firstMatch.waitForExistence(timeout: 15))
        let email = form.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS[c] 'email' OR placeholderValue CONTAINS[c] 'email'")
        ).firstMatch
        XCTAssertTrue(email.waitForExistence(timeout: 5))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(email.waitForExistence(timeout: 5))
        let close = browser.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "Done", "Close"])).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        let cancelled = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Sign-in cancelled'")).firstMatch
        XCTAssertTrue(cancelled.waitForExistence(timeout: 8))
        XCTAssertTrue(start.isHittable)
        XCTAssertFalse(app.buttons["Create my private space"].exists)
        start.tap()
        XCTAssertTrue(email.waitForExistence(timeout: 15))
        close.tap()
        XCTAssertTrue(cancelled.waitForExistence(timeout: 8))
        XCTAssertTrue(start.isHittable)
        app.terminate()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 5))
        app.launch()
        XCTAssertTrue(start.waitForExistence(timeout: 18))
        XCTAssertTrue(start.isHittable)
        XCTAssertFalse(app.buttons["Cancel sign-in"].exists)
        XCTAssertFalse(app.buttons["Connect this device"].exists)
        XCTAssertFalse(email.exists)
        XCTAssertFalse(app.buttons["Get urgent help"].exists)
    }
}
#endif

#if targetEnvironment(simulator) && DEBUG
final class InterruptedOpeningTests: XCTestCase {
    @MainActor func testInterruptedOpeningRetainsRetryAfterBackground() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        let device = XCUIDevice.shared
        device.orientation = .portrait
        defer { device.orientation = .portrait }
        app.launchArguments += [
            "-InterruptInitialDocument",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityExtraExtraExtraLarge",
        ]
        app.launch()
        let help = app.buttons["Get urgent help"].firstMatch
        let retry = app.buttons["Try again"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 6))
        XCTAssertEqual(app.staticTexts.matching(identifier: "Opening HerSpace…").count, 1)
        XCTAssertFalse(app.staticTexts["Connecting…"].exists)
        XCTAssertFalse(help.exists)
        XCTAssertTrue(retry.isHittable)
        device.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        app.activate()
        XCTAssertTrue(retry.waitForExistence(timeout: 6))
        XCTAssertFalse(help.exists)
        device.orientation = .landscapeLeft
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let frame = app.frame
            return frame.width > frame.height && retry.exists && retry.isHittable
                && frame.contains(retry.frame)
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 5), .completed)
        XCTAssertFalse(help.exists)
        device.orientation = .portrait
        XCTAssertTrue(retry.isHittable)
        retry.tap()
        XCTAssertTrue(app.buttons["Start privately"].firstMatch.waitForExistence(timeout: 6))
    }

    @MainActor func testRetryWhenWebKitCannotOpenTheFirstDocument() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments.append("-InterruptInitialDocument")
        app.launch()
        let help = app.buttons["Get urgent help"].firstMatch
        let retry = app.buttons["Try again"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 6))
        XCTAssertEqual(app.staticTexts.matching(identifier: "Opening HerSpace…").count, 1)
        XCTAssertFalse(app.staticTexts["Connecting…"].exists)
        XCTAssertFalse(help.exists)
        XCTAssertTrue(retry.isHittable)
        XCTAssertFalse(app.buttons["Start privately"].exists)
        retry.tap()
        XCTAssertTrue(app.buttons["Start privately"].firstMatch.waitForExistence(timeout: 6))
        XCTAssertFalse(retry.exists)
        XCTAssertFalse(help.exists)
    }
}
#endif

#if targetEnvironment(simulator) && !DEBUG && HERSPACE_RESTRICTED_AUTH && HERSPACE_LOOPBACK_CHECK
final class LocalAccountTests: XCTestCase {
    private let app = XCUIApplication()
    private var approval: XCUIElement { app.links["Confirm isolated sign-in"].firstMatch }
    private var value: XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Pain 0/10'")).firstMatch }
    private func button(_ name: String) -> XCUIElement { app.buttons[name].firstMatch }
    private func tap(_ name: String) {
        let control = button(name)
        XCTAssertTrue(control.waitForExistence(timeout: 6), name)
        for _ in 0..<4 {
            if control.isHittable { break }
            if control.frame.midY > app.frame.midY { app.swipeUp() } else { app.swipeDown() }
        }
        XCTAssertTrue(control.isHittable, name)
        control.tap()
    }
    private func expectSignIn() {
        XCTAssertTrue(button("Sign in").waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "Sign in").count, 1)
        XCTAssertFalse(button("Get urgent help").exists)
        for title in ["Start privately", "Explore a sample", "Continue with Email", "Quick check-in"] {
            XCTAssertFalse(button(title).exists)
        }
    }

    private func connect() {
        tap("Sign in")
        XCTAssertTrue(approval.waitForExistence(timeout: 10))
        approval.tap()
        XCTAssertTrue(approval.waitForNonExistence(timeout: 6))
        XCTAssertTrue(button("Connect this device").waitForExistence(timeout: 8))
        XCTAssertFalse(button("Create my private space").exists)
        tap("Connect this device")
    }

    private func reviewDevices() {
        XCTAssertTrue(button("Check removal status").waitForExistence(timeout: 6))
        tap("Devices")
        XCTAssertTrue(app.staticTexts["Paired devices"].firstMatch.waitForExistence(timeout: 6))
        let current = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'This iPhone' OR label CONTAINS 'This iPad'")).firstMatch
        XCTAssertTrue(current.waitForExistence(timeout: 6))
        XCTAssertFalse(button("Get help").exists)
        XCTAssertFalse(button("Get urgent help").isHittable)
        tap("Close")
    }

    private func reviewHelpAndHistory() {
        XCTAssertTrue(button("Quick check-in").waitForExistence(timeout: 6))
        XCTAssertEqual(app.buttons.matching(identifier: "Get urgent help").count, 1)
        tap("Get urgent help")
        XCTAssertTrue(app.staticTexts["Please get urgent help now"].firstMatch.waitForExistence(timeout: 5))
        let support = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'App support'")).firstMatch
        XCTAssertTrue(support.waitForExistence(timeout: 5))
        if !support.isHittable { app.swipeUp() }
        support.tap()
        let reference = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'error reference' OR label == 'Support reference'")).firstMatch
        XCTAssertTrue(reference.waitForExistence(timeout: 5))
        tap("Close")
        tap("History")
        let calendar = app.switches["Calendar"].firstMatch
        XCTAssertTrue(calendar.waitForExistence(timeout: 5))
        XCTAssertTrue(calendar.isHittable)
        calendar.tap()
        XCTAssertTrue(button("Previous month").waitForExistence(timeout: 5))
        tap("Close")
        tap("Homegirl")
        XCTAssertTrue(button("Send message").waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "Get urgent help").count, 1)
        let reminders = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Phone reminders and haptics'"))
        XCTAssertEqual(reminders.count, 0)
        tap("Today")
        XCTAssertTrue(reminders.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(reminders.count, 1)
        XCTAssertTrue(reminders.firstMatch.isHittable)
    }

    private func cancelBoxPermission() {
        tap("Account & privacy")
        tap("Sharing choices")
        XCTAssertTrue(button("Approve").waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Server mode'")).firstMatch.exists)
        tap("Approve")
        XCTAssertTrue(button("Allow this use").waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "Close").count, 1)
        tap("Cancel")
        XCTAssertTrue(button("Approve").waitForExistence(timeout: 5))
        XCTAssertFalse(button("Allow this use").exists)
        tap("Close")
    }

    private func openBrief() {
        tap("Vault")
        let brief = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Visit Brief ' AND label CONTAINS '.pdf'")).firstMatch
        XCTAssertTrue(brief.waitForExistence(timeout: 6))
        brief.tap()
        XCTAssertTrue(value.waitForExistence(timeout: 6))
    }

    private func signOut() {
        tap("Account & privacy")
        tap("Sign out")
        tap("Confirm sign out")
        expectSignIn()
        app.terminate()
        app.launch()
        expectSignIn()
    }

    func testRetryWithoutAccessService() {
        continueAfterFailure = false
        app.launch()
        let retry = button("Try again")
        for attempt in 0..<2 {
            XCTAssertTrue(retry.waitForExistence(timeout: 6))
            XCTAssertTrue(retry.isHittable)
            XCTAssertFalse(button("Get urgent help").exists)
            XCTAssertFalse(button("Sign in").exists)
            if attempt == 0 { retry.tap() }
        }
    }

    func testHomegirlKeyboardAndDevices() {
        continueAfterFailure = false
        app.launch()
        expectSignIn()
        connect()
        tap("Skip for now")
        reviewDevices()
        tap("Homegirl")
        checkComposer()
    }

    func testOptionalSetupAndConversation() {
        continueAfterFailure = false
        app.launch()
        expectSignIn()
        connect()
        tap("Skip for now")
        reviewDevices()
        let alerts = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts
        let deny = alerts.buttons.matching(NSPredicate(
            format: "label IN %@", ["Don’t Allow", "Don't Allow"]
        )).firstMatch
        func option(_ label: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
        }
        func choose(_ title: String) {
            let element = option(title)
            XCTAssertTrue(element.waitForExistence(timeout: 6), title)
            if !element.isHittable { app.swipeUp() }
            XCTAssertTrue(element.isHittable, title)
            element.tap()
        }
        XCTAssertTrue(option("Use voice").waitForExistence(timeout: 6))
        XCTAssertFalse(alerts.firstMatch.exists)
        XCTAssertFalse(option("Microphone").exists)
        XCTAssertTrue(button("Get urgent help").isHittable)
        capture("options")
        choose("Use voice")
        XCTAssertTrue(app.staticTexts["What Deepgram receives"].firstMatch.waitForExistence(timeout: 6))
        XCTAssertFalse(deny.exists)
        tap("Allow this use")
        for title in ["Microphone", "Notifications"] {
            choose(title)
            XCTAssertFalse(deny.exists)
            tap("Continue")
            XCTAssertTrue(deny.waitForExistence(timeout: 6), title)
            deny.tap()
            XCTAssertTrue(deny.waitForNonExistence(timeout: 6))
            XCTAssertTrue(option(title).waitForNonExistence(timeout: 6))
        }
        tap("Not now")
        app.terminate()
        app.launch()
        XCTAssertTrue(button("Quick check-in").waitForExistence(timeout: 8))
        XCTAssertFalse(option("Use voice").exists)
        XCTAssertFalse(option("Assist with replies").exists)
        XCTAssertFalse(deny.exists)
        tap("Homegirl")
        let field = app.textFields["Your message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 6))
        field.tap()
        field.typeText("Hello Homegirl")
        tap("Send message")
        XCTAssertTrue(button("Review message").waitForExistence(timeout: 6))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Model unavailable'")).firstMatch.exists)
        checkComposer()
    }

    private func capture(_ name: String) {
        let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    private func checkComposer() {
        let field = app.textFields["Your message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 6))
        field.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        field.typeText("A quiet moment")
        capture("typing")
        XCTAssertFalse(app.toolbars.buttons["Done"].exists)
        XCTAssertFalse(button("Today").isHittable)
        XCTAssertTrue(button("Send message").isHittable)
        XCTAssertFalse(button("Dismiss keyboard").exists)
        let typingFrame = field.frame
        XCTAssertLessThanOrEqual(button("Send message").frame.maxY, keyboard.frame.minY)
        XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.26)).tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 4))
        XCTAssertTrue(button("Today").waitForExistence(timeout: 4))
        XCTAssertEqual(field.frame.minX, typingFrame.minX, accuracy: 1)
        XCTAssertEqual(field.frame.width, typingFrame.width, accuracy: 1)
        XCTAssertEqual(field.value as? String, "A quiet moment")
        capture("dismissed")
        field.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertFalse(button("Dismiss keyboard").exists)
        XCTAssertFalse(button("Today").isHittable)
        let start = field.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.55))
        let end = start.withOffset(CGVector(dx: 0, dy: 120))
        start.press(forDuration: 0.08, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.05)
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 4))
        capture("dragged")
        XCTAssertEqual(field.value as? String, "A quiet moment")
        XCTAssertTrue(button("Today").isHittable)
    }

    func testAccountReturnAndSavedCheckIn() {
        continueAfterFailure = false
        app.launch()
        expectSignIn()
        tap("Sign in")
        XCTAssertTrue(approval.waitForExistence(timeout: 10))
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "Done", "Close"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 4))
        cancel.tap()
        let cancelled = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Sign-in cancelled'")).firstMatch
        XCTAssertTrue(cancelled.waitForExistence(timeout: 6))
        expectSignIn()
        connect()
        tap("Skip for now")
        reviewDevices()
        reviewHelpAndHistory()
        tap("Quick check-in")
        let dateControl = app.otherElements["Check-in date"].firstMatch
        XCTAssertTrue(dateControl.waitForExistence(timeout: 6))
        XCTAssertTrue(dateControl.isHittable)
        XCTAssertGreaterThan(dateControl.frame.minX, app.frame.minX)
        XCTAssertLessThan(dateControl.frame.maxX, app.frame.maxX)
        tap("Record no pain")
        tap("Save check-in")
        tap("Use this check-in in a visit brief")
        let selection = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS '1 chosen'")).firstMatch
        XCTAssertTrue(selection.waitForExistence(timeout: 6))
        tap("Preview one-page brief")
        XCTAssertTrue(app.images["Single-page visit brief. Full text follows."].waitForExistence(timeout: 6))
        app.swipeUp()
        XCTAssertTrue(value.waitForExistence(timeout: 6))
        tap("Keep privately in Vault")
        XCTAssertTrue(button("Download one-page PDF").waitForExistence(timeout: 6))
        tap("Close")
        tap("Today")
        let saved = app.staticTexts["Check-in saved"].firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 6))
        app.terminate()
        app.launch()
        XCTAssertTrue(saved.waitForExistence(timeout: 10))
        XCTAssertFalse(approval.exists)
        XCTAssertFalse(button("Sign in").exists)
        XCTAssertTrue(button("Quick check-in").isHittable)
        openBrief()
        tap("Close")
        signOut()
        XCTAssertFalse(saved.exists)
    }

    func testSelectFolderAndCancelDelivery() {
        continueAfterFailure = false
        app.launch()
        expectSignIn()
        connect()
        reviewDevices()
        cancelBoxPermission()
        openBrief()
        tap("Review Box access")
        let recipient = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'What Box receives'")).firstMatch
        XCTAssertTrue(recipient.waitForExistence(timeout: 6))
        XCTAssertTrue(button("Allow Box file access").exists)
        tap("Return to visit brief")
        XCTAssertTrue(value.waitForExistence(timeout: 6))
        XCTAssertFalse(button("Check my folders").exists)
        tap("Review Box access")
        XCTAssertTrue(recipient.waitForExistence(timeout: 6))
        tap("Allow Box file access")
        tap("Check my folders")
        let folder = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH 'VisitBriefs' AND label CONTAINS 'Folder 23'"
        )).firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 6))
        folder.tap()
        tap("Use selected folders")
        let destination = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'VisitBriefs · Folder 23'")).firstMatch
        XCTAssertTrue(destination.waitForExistence(timeout: 6))
        tap("Return to visit brief")
        XCTAssertTrue(value.waitForExistence(timeout: 6))
        tap("Save to Box")
        XCTAssertTrue(button("Confirm Box delivery").waitForExistence(timeout: 6))
        tap("Cancel")
        XCTAssertTrue(button("Save to Box").waitForExistence(timeout: 6))
        XCTAssertFalse(button("Confirm Box delivery").exists)
    }

    func testConfirmDeliveryAndVerifyCopies() {
        continueAfterFailure = false
        app.launch()
        XCTAssertTrue(button("Quick check-in").waitForExistence(timeout: 10))
        XCTAssertFalse(button("Sign in").exists)
        openBrief()
        tap("Save to Box")
        let destination = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '/HerSpace/VisitBriefs/'")).firstMatch
        XCTAssertTrue(destination.waitForExistence(timeout: 6))
        tap("Confirm Box delivery")
        let sent = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'PDF and Markdown saved in Box'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 6))
        tap("Check saved copies in Box")
        XCTAssertTrue(app.staticTexts["Both Box copies match this brief."].firstMatch.waitForExistence(timeout: 6))
        tap("Close")
        signOut()
    }
}
#endif
