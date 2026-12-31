package xyz.herspace.app

import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import org.junit.Test

class TrackingHistoryTest : InstalledJourney() {
    private val question = "When is my next period?"
    private val estimate = "Your next period is estimated for"
    private val historical = "This reply used earlier tracking settings"

    private fun askForEstimate() {
        pair()
        activate(visible("cycle details", true) { "Add your dates" in it && "View details" in it })
        activate(visible("Flow", true) { "Flow" in it || "Choose flow" in it })
        tap("Light")
        tap("Save period")
        visible("Quick check-in", true)
        tap("Homegirl")
        val field = visible("message field") { "Your message" in it || "Write a message" in it }
        check(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, question)
        })) { "Unavailable: type a question" }
        tap("Send message")
        visible("initial estimate") { estimate in it }
    }

    @Test fun pauseAndOpenEarlierMessage() {
        askForEstimate()
        tap("Today")
        tap("Quick check-in")
        activate(visible("pregnancy context", true) { "Pregnancy context for this check-in" in it })
        tap("Not sure if I’m pregnant")
        tap("Save check-in")
        tap("Done")
        tap("Homegirl")
        reviewEarlierAnswer()
    }

    @Test fun waitForOtherDevice() {
        askForEstimate()
        waitForPeerEdit {
            InstalledControls.find(ui, app) { it.text?.contains(historical) == true } != null
        }
        reviewEarlierAnswer()
    }

    @Test fun retryAfterInterruptedUpdate() {
        askForEstimate()
        val draft = "Keep this question unsent"
        val field = visible("message field") { "Your message" in it || "Write a message" in it }
        check(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, draft)
        })) { "Unavailable: enter unsent question" }
        waitForPeerEdit { InstalledControls.action(ui, app, "Try again") != null }
        visible("tracking change during the failed read") { "Tracking changed" in it }
        check(InstalledControls.find(ui, app) {
            it.text?.contains(estimate) == true || it.contentDescription?.contains(estimate) == true
        } == null) { "A stale date remained during the interruption." }
        visible("question during interruption") { draft in it }
        tap("Get urgent help")
        tap("Close")
        tap("Today")
        tap("History")
        visible("recorded period in History") { "Period ·" in it || "Recorded period" in it }
        tap("Close")
        tap("Try again")
        visible("pause after retry") { "Estimates paused" in it }
        tap("Homegirl")
        visible("question after retry") { draft in it }
        reviewEarlierAnswer(draft)
    }

    private fun reviewEarlierAnswer(draft: String? = null) {
        visible("previous tracking settings") { historical in it }
        check(InstalledControls.find(ui, app) {
            it.text?.contains(estimate) == true || it.contentDescription?.contains(estimate) == true
        } == null) { "An earlier estimate returned to the active conversation." }
        tap("View saved message in History")
        visible("saved question") { question in it }
        visible("saved estimate") { estimate in it }
        tap("Close")
        tap("Homegirl")
        visible("earlier message after return") { historical in it }
        if (draft == null) return leave()
        visible("unsent question after History") { draft in it }
        tap("Account & privacy")
        tap("Sign out")
        visible("unsent message warning") { "You have an unsaved check-in or message" in it }
        tap("Discard and sign out")
        visible("Start privately", true)
    }
}
