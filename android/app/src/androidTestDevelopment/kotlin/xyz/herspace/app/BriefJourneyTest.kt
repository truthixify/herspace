package xyz.herspace.app

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Test

class BriefJourneyTest : InstalledJourney() {
    private fun chooseDownload(file: String, cancel: Boolean = false) {
        val end = SystemClock.elapsedRealtime() + 8000
        var edited = false
        var files = false
        do {
            ui.waitForIdle(100, 2000)
            if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
            val root = ui.rootInActiveWindow ?: continue
            if (root.packageName?.toString()?.endsWith(".documentsui") == true) {
                files = true
                if (root.findAccessibilityNodeInfosByText("Downloads").isEmpty()) continue
                val field = root.findAccessibilityNodeInfosByText(if (edited) file else "HerSpace.pdf")
                    .firstOrNull { it.isEditable && it.isEnabled } ?: continue
                if (cancel) {
                    check(ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
                    return
                }
                if (!edited) {
                    edited = field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
                        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, file)
                    })
                    continue
                }
                val save = root.findAccessibilityNodeInfosByText("Save").firstOrNull {
                    it.isVisibleToUser && it.isClickable && it.isEnabled && it.text?.toString()?.equals("Save", true) == true
                } ?: continue
                InstalledControls.tap(ui, save)
                return
            }
            if (InstalledControls.find(ui, app) {
                    it.text?.contains("Couldn’t open a file") == true
                } != null) error("Unavailable: opening Files for the paired session")
        } while (SystemClock.elapsedRealtime() < end)
        error("Unavailable: Files download controls, opened=$files edited=$edited")
    }

    private fun newFile(): String {
        val file = requireNotNull(InstrumentationRegistry.getArguments().getString("copy"))
        check(Regex("brief-[a-f0-9-]{36}\\.pdf").matches(file))
        return file
    }

    private fun selectEmptyFile(file: String) {
        tap("Download one-page PDF")
        chooseDownload(file)
        visible("Save to selected file", true)
        val empty = ui.executeShellCommand("stat -c %s /sdcard/Download/$file")
        ParcelFileDescriptor.AutoCloseInputStream(empty).bufferedReader().use {
            check(it.readText().trim() == "0") { "Unavailable: empty file before confirmation" }
        }
    }

    @Test fun reviewAndKeep() {
        pair()
        tap("Quick check-in")
        tap("Record no pain")
        visible("Clear pain rating", true)
        tap("Save check-in")
        tap("Use this check-in in a visit brief")
        visible("chosen check-in") { "1 chosen" in it }
        tap("Preview one-page brief")
        visible("Single-page visit brief. Full text follows.")
        visible("review text") { "Pain 0/10" in it }
        tap("Keep privately in Vault")
        selectEmptyFile(newFile())
    }

    private fun reopen() {
        tap("Vault")
        val saved = visible("saved PDF", true) { "Visit Brief " in it && ".pdf" in it }
        InstalledControls.tap(ui, saved)
        visible("saved text") { "Pain 0/10" in it }
    }

    @Test fun reopenDuringEdit() {
        reopen()
        selectEmptyFile(newFile())
        val warning = "This brief is out of date."
        waitForPeerEdit {
            InstalledControls.find(ui, app) { it.text?.contains(warning) == true } != null
        }
        visible("outdated brief") { warning in it }
        visible("original text") { "Pain 0/10" in it }
        for (label in listOf("Download one-page PDF", "Save to selected file")) {
            check(InstalledControls.action(ui, app, label) == null) { "Unavailable: removed $label action" }
        }
    }

    @Test fun observeSourceRemoval() {
        reopen()
        visible("outdated brief") { "This brief is out of date." in it }
        val notice = "A source was removed. Prepare a new brief."
        waitForPeerEdit {
            InstalledControls.find(ui, app) { it.text?.contains(notice) == true } != null
        }
        visible(notice)
        check(InstalledControls.find(ui, app) { it.text?.contains("Pain 0/10") == true } == null)
        check(InstalledControls.action(ui, app, "Download one-page PDF") == null)
        tap("Close")
        leave()
    }

    @Test fun reopenAfterRestart() {
        reopen()
        val file = newFile()
        tap("Download one-page PDF")
        chooseDownload(file, cancel = true)
        visible("Save cancelled. No data was sent to a file.")
        check(InstalledControls.action(ui, app, "Save to selected file") == null)
        selectEmptyFile(file)
        tap("Save to selected file")
        visible("Saved a copy to the location you chose.")
        tap("Close")
        leave()
    }
}
