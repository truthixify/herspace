package xyz.herspace.app

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Test

class TypeChangeTest : InstalledJourney() {
    private fun shell(command: String): String =
        ParcelFileDescriptor.AutoCloseInputStream(ui.executeShellCommand(command))
            .bufferedReader().use { it.readText().trim() }

    private fun checkPresentation(expected: String, measure: () -> Pair<Int, String>) {
        val deadline = SystemClock.elapsedRealtime() + 8000
        val actual = LinkedBlockingQueue<String>()
        var last = ""
        do {
            check(!host.isDestroyed) { "Unavailable: activity lost during display change" }
            test.runOnMainSync {
                val web = host.bridge?.webView ?: return@runOnMainSync
                val (value, script) = measure()
                web.evaluateJavascript(script) {
                    actual.offer("$value:$it")
                }
            }
            last = actual.poll(100, TimeUnit.MILLISECONDS) ?: continue
            if (last == expected) return
            ui.waitForIdle(100, 2000)
        } while (SystemClock.elapsedRealtime() < deadline)
        error("Unavailable: expected $expected, observed $last")
    }

    private fun size(zoom: Int, layout: String) = checkPresentation("$zoom:\"$layout\"") {
        host.bridge.webView.settings.textZoom to "document.documentElement.dataset.textSize || 'standard'"
    }

    private fun appearance(dark: Boolean, signedIn: Boolean) {
        val color = Color.parseColor(if (dark) "#161311" else "#f7f3ee")
        val background = if (dark) "rgb(22, 19, 17)" else "rgb(247, 243, 238)"
        val controls = if (signedIn) "Account & privacy" else ""
        checkPresentation("$color:\"$background|$controls|0\"") {
            host.canvas to """
                [getComputedStyle(document.body).backgroundColor,
                    Array.from(document.querySelectorAll('.app-head button'), b => b.ariaLabel).join(','),
                    document.querySelectorAll('button[aria-label*="theme"]').length
                ].join('|')
            """.trimIndent()
        }
    }

    private fun bellOn(screen: String) {
        val count = if (screen == "Today") 1 else 0
        checkPresentation("1:\"$screen|$count|$count\"") {
            1 to """
              (() => {
                const label = 'button[aria-label="Phone reminders and haptics"]';
                return [document.querySelector('main.content')?.getAttribute('aria-label') || 'Entry',
                  document.querySelectorAll(label).length,
                  document.querySelectorAll('main[aria-label="Today"] .welcome ' + label + ' svg').length
                ].join('|')
              })()
            """.trimIndent()
        }
    }

    private fun verifyBell() {
        bellOn("Today")
        tap("Phone reminders and haptics")
        visible("Allow phone reminders", true)
        tap("Close")
        for (tab in listOf("Homegirl", "Care", "Vault")) {
            tap(tab)
            bellOn(tab)
        }
        tap("Account & privacy")
        visible("Refresh devices", true)
        bellOn("Vault")
        tap("Close")
        tap("Today")
        bellOn("Today")
    }

    @Test fun followSystemAppearance() {
        check(InstrumentationRegistry.getArguments().getString("appearanceCheck") == "true")
        val original = shell("cmd uimode night").substringAfter("Night mode: ")
        check(original == "yes" || original == "no")
        visible("Start privately", true)
        try {
            bellOn("Entry")
            appearance(original == "yes", false)
            shell("cmd uimode night no")
            appearance(false, false)
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
            shell("cmd uimode night yes")
            appearance(true, false)
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
            pair()
            visible("Quick check-in", true)
            appearance(true, true)
            tap("Get urgent help")
            tap("Close")
            tap("Quick check-in")
            tap("Record no pain")
            visible("Clear pain rating", true)
            shell("cmd uimode night no")
            appearance(false, true)
            visible("Clear pain rating", true)
            tap("Discard unsaved check-in")
            tap("Discard answers")
            verifyBell()
        } finally {
            shell("cmd uimode night $original")
        }
    }

    @Test fun privateAppearanceOnReturn() {
        check(InstrumentationRegistry.getArguments().getString("appearanceCheck") == "true")
        val original = shell("cmd uimode night").substringAfter("Night mode: ")
        check(original == "yes" || original == "no")
        visible("Quick check-in", true)
        appearance(original == "yes", true)
        val resume = requireNotNull(host.packageManager.getLaunchIntentForPackage(app))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        check(ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
        var covered: TextView? = null
        waitForChange(SystemClock.elapsedRealtime() + 8000, "private cover while outside the app") {
            test.runOnMainSync {
                val content = host.findViewById<ViewGroup>(android.R.id.content)
                val overlay = content.getChildAt(content.childCount - 1) as? TextView
                if (overlay?.text == "HerSpace" && overlay.isAttachedToWindow &&
                    (overlay.background as? ColorDrawable)?.color == host.canvas &&
                    host.bridge.webView.importantForAccessibility == View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                ) covered = overlay
            }
            covered != null
        }
        val shield = requireNotNull(covered)
        val dark = original == "no"
        try {
            shell(if (dark) "cmd uimode night yes" else "cmd uimode night no")
            host.startActivity(resume)
            visible("Quick check-in", true)
            appearance(dark, true)
            var refreshed = false
            test.runOnMainSync {
                refreshed = (shield.background as? ColorDrawable)?.color == host.canvas &&
                    shield.currentTextColor == (if (dark) Color.WHITE else Color.BLACK) &&
                    !shield.isAttachedToWindow &&
                    host.bridge.webView.importantForAccessibility == View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
            }
            check(refreshed) { "Unavailable: updated system appearance on the private cover before revealing Today" }
            bellOn("Today")
        } finally {
            shell("cmd uimode night $original")
        }
    }

    @Test fun todayAfterRelaunch() {
        check(InstrumentationRegistry.getArguments().getString("appearanceCheck") == "true")
        visible("Quick check-in", true)
        appearance(shell("cmd uimode night") == "Night mode: yes", true)
        verifyBell()
        leave()
        bellOn("Entry")
    }

    @Test fun resizeOpenCheckIn() {
        check(InstrumentationRegistry.getArguments().getString("fontCheck") == "true")
        val original = shell("settings get system font_scale")
        check(original == "1.0" || original == "1" || original == "null")
        pair()
        tap("Quick check-in")
        tap("Record no pain")
        visible("Clear pain rating", true)
        size(100, "standard")
        try {
            shell("settings put system font_scale 1.6")
            size(160, "large")
            visible("Clear pain rating", true)
        } finally {
            if (original == "null") shell("settings delete system font_scale")
            else shell("settings put system font_scale $original")
        }
        size(100, "standard")
        visible("Clear pain rating", true)
        tap("Discard unsaved check-in")
        tap("Discard answers")
        visible("Quick check-in", true)
        leave()
    }
}
