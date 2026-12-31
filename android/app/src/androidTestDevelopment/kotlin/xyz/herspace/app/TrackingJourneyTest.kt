package xyz.herspace.app

import org.junit.Test

class TrackingJourneyTest : InstalledJourney(reader = true) {
    private fun choose(value: String) {
        val field = visible("pregnancy context", true) { it.contains("Pregnancy context for this check-in") }
        activate(field)
        tap(value)
    }

    private fun noMovementPrompt() {
        check(InstalledControls.find(ui, app) { node ->
            listOfNotNull(node.text, node.contentDescription).any { it.contains("Reduced fetal movement") }
        } == null) { "Movement must not appear for recent or uncertain answers." }
    }

    private fun ring(caption: String) {
        visible(caption, true) { it.contains(caption) && it.contains("View details") }
    }

    private fun urgentFirst() {
        visible("Please get urgent help now")
        visible("I’ve read this alert", true)
        check(InstalledControls.find(ui, app) { node ->
            listOfNotNull(node.text, node.contentDescription).any { it.contains("View details") }
        } == null) { "The urgent warning must take priority over cycle information." }
    }

    @Test fun saveWhileReplyIsLost() {
        pair()
        tap("Quick check-in")
        choose("Not sure if I’m pregnant")
        visible("pending hold") { "Saving this for today pauses" in it }
        noMovementPrompt()
        tap("Spotting")
        visible("Please get urgent help now")
        tap("Save check-in")
        visible("protected pending entry") { "Saved on this phone." in it }
        check(InstalledControls.action(ui, app, "Use this check-in in a visit brief") == null)
        tap("Done")
        visible("unconfirmed write", true) { it.startsWith("1 pending") }
        urgentFirst()
    }

    @Test fun resolveAndResume() {
        urgentFirst()
        tap("I’ve read this alert")
        ring("Estimates paused")
        tap("Vault")
        tap("Your preferences")
        val resume = visible("resume estimates", checkBox = true) {
            "Resume cycle estimates and any enabled period reminders" in it
        }
        check(resume.isCheckable && !resume.isChecked) { "Unavailable: unchecked resume control" }
        activate(resume)
        visible("cycle length") { "Cycle length (days)" in it }
        val updated = visible("resumed", checkBox = true) {
            "Resume cycle estimates and any enabled period reminders" in it
        }
        check(updated.isCheckable && updated.isChecked) { "Unavailable: checked resume control" }
        tap("Save preferences")
        tap("Today")
        ring("Add your dates")
        tap("Quick check-in")
        choose("Pregnant in the past year, not currently")
        visible("Severe headache")
        noMovementPrompt()
        tap("Record no pain")
        tap("Save check-in")
        visible("Use this check-in in a visit brief", true)
        tap("Done")
        ring("Add your dates")
        leave()
    }
}
