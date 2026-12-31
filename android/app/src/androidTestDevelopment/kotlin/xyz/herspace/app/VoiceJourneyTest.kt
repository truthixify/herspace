package xyz.herspace.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import org.junit.Test

class VoiceJourneyTest : InstalledJourney() {
    private val record = "Hold to talk or tap to record"

    private fun permission(button: String) {
        val options = ui.serviceInfo
        options.flags = options.flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        ui.serviceInfo = options
        val end = SystemClock.elapsedRealtime() + 8000
        var prompt = false
        var rejected = false
        do {
            ui.waitForIdle(100, 2000)
            if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
            val root = ui.rootInActiveWindow ?: continue
            val owner = root.packageName?.toString() ?: continue
            if (owner == app && InstalledControls.find(ui, app) {
                    it.text?.contains("Microphone unavailable") == true
                } != null) rejected = true
            if (owner != "com.android.permissioncontroller" && owner != "com.google.android.permissioncontroller") continue
            prompt = true
            if (root.findAccessibilityNodeInfosByText("HerSpace").isEmpty()) continue
            val control = root.findAccessibilityNodeInfosByViewId("com.android.permissioncontroller:id/$button")
                .firstOrNull { it.isVisibleToUser && it.isEnabled && it.isClickable } ?: continue
            InstalledControls.tap(ui, control)
            return
        } while (SystemClock.elapsedRealtime() < end)
        error("Unavailable: system microphone choice $button, prompt=$prompt rejected=$rejected")
    }

    private fun foregroundAgain() {
        check(ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
        ui.waitForIdle(150, 2000)
        val resume = requireNotNull(host.packageManager.getLaunchIntentForPackage(app))
        resume.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        host.startActivity(resume)
        visible(record, true)
        for (label in listOf("Stop & review", "Send recording", "Discard")) {
            check(InstalledControls.find(ui, app) { it.text?.toString() == label } == null) {
                "Unavailable: interrupted microphone left $label available"
            }
        }
    }

    @Test fun recordWithoutSending() {
        pair()
        tap("Homegirl")
        tap("Test microphone")
        tap(record)
        permission("permission_deny_button")
        visible("access denied") { "Microphone unavailable" in it }
        visible("Get urgent help", true)
        tap(record)
        permission("permission_allow_foreground_only_button")
        visible("Stop & review", true)
        visible("elapsed time") { "Elapsed recording time 0:03 / 2:00" in it }
        tap("Stop & review")
        visible("Review recording · Unsent")
        visible("native PCM review") { "WAV · Microphone off" in it }
        check(InstalledControls.find(ui, app) { it.text?.toString() == "Send recording" } == null)
        tap("Edit recording")
        tap("Keep section")
        visible("edited unsent audio") { "Trimmed." in it && "WAV" in it }
        tap("Discard")
        tap("Start hands-free")
        visible("Stop & review", true)
        tap("Pause hands-free")
        visible("Review recording · Unsent")
        tap("Resume hands-free")
        check(InstalledControls.action(ui, app, "Stop & review") == null)
        tap("End hands-free")
        tap(record)
        visible("Stop & review", true)
        foregroundAgain()
        tap(record)
        tap("Stop & review")
        visible("Discard", true)
        foregroundAgain()
        leave()
    }

    @Test fun recordForLimit() {
        pair()
        tap("Homegirl")
        tap("Test microphone")
        tap(record)
        permission("permission_allow_foreground_only_button")
        visible("Stop & review", true)
        val started = SystemClock.elapsedRealtime()
        waitForChange(started + 125000, "native recording time limit") {
            InstalledControls.find(ui, app) { it.text?.contains("Time limit reached.") == true } != null
        }
        val elapsed = SystemClock.elapsedRealtime() - started
        check(elapsed in 119000..125000) { "Unavailable: recording review after $elapsed ms" }
        visible("Review recording · Unsent")
        visible("native microphone off") { "WAV · Microphone off" in it }
        check(InstalledControls.find(ui, app) { it.text?.toString() == "Send recording" } == null)
        tap("Discard")
        leave()
    }
}
