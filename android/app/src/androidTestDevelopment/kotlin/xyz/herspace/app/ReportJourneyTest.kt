package xyz.herspace.app

import android.accessibilityservice.AccessibilityService
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test

class ReportJourneyTest : InstalledJourney() {
    private fun sourceName(): String {
        val file = requireNotNull(InstrumentationRegistry.getArguments().getString("report"))
        check(Regex("report-[a-f0-9]{10}\\.pdf").matches(file))
        return file
    }

    private fun chooseInFiles(file: String? = null) {
        val deadline = SystemClock.elapsedRealtime() + 8000
        var opened = false
        var menu = false
        var downloads = false
        val stem = file?.removeSuffix(".pdf")
        fun press(node: AccessibilityNodeInfo): Boolean {
            val control = generateSequence(node) { it.parent }.firstOrNull {
                it.isClickable && it.isEnabled && it.isVisibleToUser
            } ?: return false
            return control.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        }
        try {
            waitForChange(deadline, "Files") {
                val root = ui.rootInActiveWindow ?: return@waitForChange false
                if (!root.packageName.toString().endsWith(".documentsui")) return@waitForChange false
                opened = true
                ui.waitForIdle(100, 2000)
                if (!root.refresh()) return@waitForChange false
                if (file == null || stem == null) {
                    return@waitForChange ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                }
                fun item(text: String) = root.findAccessibilityNodeInfosByText(text).firstOrNull {
                    it.isVisibleToUser && it.isEnabled &&
                        (it.text?.toString()?.equals(text, true) == true ||
                            it.contentDescription?.toString()?.equals(text, true) == true)
                }
                val target = item(file) ?: item(stem)
                if (target != null) {
                    return@waitForChange press(target)
                } else if (!downloads) {
                    val folder = item("Downloads")
                    if (folder != null) downloads = press(folder)
                    else if (!menu) item("Show roots")?.let { menu = press(it) }
                }
                false
            }
        } catch (error: IllegalStateException) {
            error("Unavailable: Files, cancel=${file == null} opened=$opened menu=$menu " +
                "downloads=$downloads")
        }
        var confirmed = false
        waitForChange(SystemClock.elapsedRealtime() + 8000, "return from Files, cancel=${file == null}") {
            val root = ui.rootInActiveWindow ?: return@waitForChange false
            if (root.packageName.toString() == app) return@waitForChange true
            if (!confirmed && file != null && root.packageName.toString().endsWith(".documentsui")) {
                root.findAccessibilityNodeInfosByText("Open").firstOrNull {
                    it.isVisibleToUser && it.isEnabled && it.text?.toString()?.equals("Open", true) == true
                }?.let { confirmed = press(it) }
            }
            false
        }
    }

    @Test fun addPrivateReport() {
        val file = sourceName()
        pair()
        visible("Quick check-in", true)
        tap("Vault")
        tap("Add a private report")
        visible("private destination") { "sends nothing to Box" in it }
        activate(visible("initial file chooser", true) { it == "Choose a file" })
        chooseInFiles()
        val chooser = try {
            visible("file chooser after cancellation", true) { it == "Choose a file" }
        } catch (error: IllegalStateException) {
            val controls = listOf("Add a private report", "Choose a different file", "Quick check-in",
                "Unlock HerSpace", "Start privately", "Try again", "Get urgent help", "Close")
            val present = controls.filter { InstalledControls.action(ui, app, it) != null }
            val foreground = ui.rootInActiveWindow?.packageName?.toString() == app
            error("Unavailable: return to import, foreground=$foreground controls=$present")
        }
        check(InstalledControls.action(ui, app, "Keep in my private space") == null)
        activate(chooser)
        chooseInFiles(file)
        try {
            visible("chosen source") { file in it }
        } catch (error: IllegalStateException) {
            val root = ui.rootInActiveWindow
            val controls = listOf("Keep in my private space", "Rename the file", "Choose a searchable",
                "Choose a nonempty", "Unable to reach", "could not be read", "Checking the file",
                "Choose a file", "Open", "Unlock HerSpace", "Quick check-in", "Add a private report", "Close")
            val present = controls.filter { root?.findAccessibilityNodeInfosByText(it)?.isNotEmpty() == true }
            error("Unavailable: selected file, foreground=${root?.packageName == app} " +
                "files=${root?.packageName.toString().endsWith(".documentsui")} controls=$present")
        }
        tap("Keep in my private space")
        visible("private original") { "Private space ·" in it }
        visible("report date") { "Mar 12, 2026" in it }
        visible("original text") { "Visit preparation" in it }
        tap("Close")
        activate(visible("saved report", true) { file in it })
        visible("reopened original") { "Visit preparation" in it }
        tap("Close")
        leave()
    }

    @Test fun reviewSavedReport() {
        val file = sourceName()
        tap("Start privately")
        tap("Choose a test identity")
        tap("June")
        tap("Verify and continue")
        visible("Quick check-in", true)
        tap("Vault")
        activate(visible("private report after sign-in", true) { file in it })
        fun decide(test: String, action: String) {
            activate(visible("decision for $test", true) { "Decision for $test" in it })
            tap(action)
        }
        decide("Ferritin", "Correct and include")
        val field = visible("original value") { it == "19.2" }
        check(field.isEditable && field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "21.6")
        })) { "Unavailable: replacing the value in the saved report" }
        visible("corrected value") { it == "21.6" }
        decide("Hemoglobin", "Exclude this result")
        decide("TSH", "Include as shown")
        tap("Save review")
        visible("Review saved. 2 results included.")
        tap("Choose results for a visit brief")
        visible("fresh selection") { "0 chosen" in it }
        visible("confirmed result", checkBox = true) { "TSH 1.29" in it }
        val corrected = visible("amended result", checkBox = true) { "Ferritin 21.6" in it }
        check(!corrected.isChecked)
        activate(corrected)
        visible("the one chosen result") { "1 chosen" in it }
        tap("Preview one-page brief")
        visible("preview of correction") { "Ferritin 21.6" in it }
        tap("Keep privately in Vault")
        visible("Download one-page PDF", true)
        tap("Close")
        leave()
    }
}
