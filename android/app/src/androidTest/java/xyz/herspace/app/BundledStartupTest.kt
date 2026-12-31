package xyz.herspace.app

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertTrue
import org.junit.Test

internal object InstalledControls {
    fun action(ui: UiAutomation, app: String, label: String): AccessibilityNodeInfo? {
        return find(ui, app) { node ->
            node.isVisibleToUser && node.isEnabled && node.isClickable &&
                (node.text?.toString() == label || node.contentDescription?.toString() == label) &&
                !Rect().also(node::getBoundsInScreen).isEmpty
        }
    }

    fun find(ui: UiAutomation, app: String, matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        val root = ui.rootInActiveWindow ?: return null
        if (root.packageName?.toString() != app) return null
        // Android WebView exposes virtual descendants that a native text search may omit.
        fun find(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
            if (matches(node)) return node
            for (index in 0 until node.childCount) {
                val child = node.getChild(index) ?: continue
                find(child)?.let { return it }
            }
            return null
        }
        return find(root)
    }

    fun tap(ui: UiAutomation, node: AccessibilityNodeInfo) {
        val bounds = Rect().also(node::getBoundsInScreen)
        val downAt = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val touch = MotionEvent.obtain(
                downAt, SystemClock.uptimeMillis(), action,
                bounds.exactCenterX(), bounds.exactCenterY(), 0
            )
            touch.source = InputDevice.SOURCE_TOUCHSCREEN
            try {
                assertTrue(ui.injectInputEvent(touch, true))
            } finally {
                touch.recycle()
            }
        }
    }
}

class BundledStartupTest {
    @Test fun measuresEntryAndOpensSignInDetails() = openEntry(false)

    @Test fun screenReaderActionsOpenAndCloseSignInDetails() = openEntry(true)

    private fun openEntry(explore: Boolean) {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val ui = if (explore) test.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
            else test.uiAutomation
        val ready = Semaphore(0)
        val isolated = InstrumentationRegistry.getArguments().getString("closedRelease") == "true"
        val app = if (isolated) "xyz.herspace.app" else context.packageName
        if (isolated) {
            check(Build.HARDWARE in setOf("ranchu", "goldfish"))
            check(context.packageName == "xyz.herspace.app.debug")
        }
        ui.setOnAccessibilityEventListener { event ->
            if (event.packageName?.toString() == app) ready.release()
        }
        fun awaitButton(name: String, deadline: Long, focused: Boolean = false): AccessibilityNodeInfo {
            while (true) {
                ready.drainPermits()
                if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
                val button = InstalledControls.action(ui, app, name)
                val remaining = deadline - SystemClock.elapsedRealtime()
                check(remaining > 0) { "Could not reach $name" }
                if (button != null && (!focused || button.isAccessibilityFocused)) return button
                // A WebView may publish virtual descendants after its last window event.
                ready.tryAcquire(minOf(remaining, 16L), TimeUnit.MILLISECONDS)
            }
        }
        try {
            if (explore) {
                val manager = context.getSystemService(AccessibilityManager::class.java)
                check(manager.isTouchExplorationEnabled &&
                    manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_SPOKEN)
                        .any { it.id != null }
                ) { "Enable a screen reader on the dedicated test emulator before checking accessibility actions." }
            }
            val start = SystemClock.elapsedRealtime()
            if (isolated) {
                val request = ui.executeShellCommand("am start -W -n xyz.herspace.app/xyz.herspace.app.MainActivity")
                val result = ParcelFileDescriptor.AutoCloseInputStream(request).bufferedReader().use { it.readText() }
                check(result.contains("LaunchState: COLD") && result.contains("Status: ok"))
                val firstFrame = Regex("TotalTime: ([0-9]+)").find(result)?.groupValues?.get(1)
                test.sendStatus(2, Bundle().apply {
                    putString("stream", "HerSpace first frame ms=$firstFrame\n")
                })
            } else {
                val open = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                test.startActivitySync(open)
            }
            val entry = awaitButton("Why can’t I sign in?", start + 8000)
            if (explore) ui.waitForIdle(100, 2000)
            val elapsed = SystemClock.elapsedRealtime() - start
            fun activate(button: AccessibilityNodeInfo) {
                if (!explore) return InstalledControls.tap(ui, button)
                assertTrue(button.isAccessibilityFocused || button.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS))
                val focused = awaitButton(
                    (button.text ?: button.contentDescription).toString(),
                    SystemClock.elapsedRealtime() + 4000,
                    focused = true,
                )
                assertTrue(focused.performAction(AccessibilityNodeInfo.ACTION_CLICK))
            }
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
            activate(entry)
            val close = awaitButton("Close", SystemClock.elapsedRealtime() + 4000)
            assertTrue("The sign-in explanation must be readable",
                InstalledControls.find(ui, app) {
                    it.isVisibleToUser && it.text?.toString()?.contains("no sign-in service connected") == true
                } != null
            )
            activate(close)
            awaitButton("Why can’t I sign in?", SystemClock.elapsedRealtime() + 4000)
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
            test.sendStatus(2, Bundle().apply {
                putString("stream", "HerSpace launch to accessible entry ms=$elapsed cold=$isolated\n")
            })
        } finally {
            ui.setOnAccessibilityEventListener(null)
        }
    }
}
