package xyz.herspace.app

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Before

abstract class InstalledJourney(private val reader: Boolean = false) {
    protected val test = InstrumentationRegistry.getInstrumentation()
    private val context = test.targetContext
    protected val app = context.packageName
    protected val ui = if (reader) test.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        else test.uiAutomation
    private val changes = Semaphore(0)
    protected lateinit var host: MainActivity

    @Before fun launch() {
        check(app == "xyz.herspace.app.development")
        check(Build.HARDWARE in setOf("ranchu", "goldfish"))
        if (reader) {
            val manager = context.getSystemService(AccessibilityManager::class.java)
            check(manager.isTouchExplorationEnabled &&
                manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_SPOKEN)
                    .any { it.id != null }
            ) { "Unavailable: enable the screen reader on the dedicated emulator" }
        }
        ui.setOnAccessibilityEventListener { if (it.packageName?.toString() == app) changes.release() }
        host = test.startActivitySync(
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ) as MainActivity
    }

    @After fun stopListening() {
        ui.setOnAccessibilityEventListener(null)
    }

    protected fun waitForChange(end: Long, label: String, ready: () -> Boolean) {
        do {
            changes.drainPermits()
            if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
            if (ready()) return
            changes.tryAcquire(1, TimeUnit.SECONDS)
        } while (SystemClock.elapsedRealtime() < end)
        error("Unavailable: $label")
    }

    protected fun waitForPeerEdit(ready: () -> Boolean) =
        waitForChange(SystemClock.elapsedRealtime() + 75000, "correction from second device while the sheet was open", ready)

    protected fun visible(
        label: String,
        button: Boolean = false,
        checkBox: Boolean = false,
        matches: (String) -> Boolean = { it == label }
    ): AccessibilityNodeInfo {
        val end = SystemClock.elapsedRealtime() + 8000
        do {
            changes.drainPermits()
            if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
            val target = InstalledControls.find(ui, app) { node ->
                (!button || (node.isClickable && node.isEnabled)) &&
                    (!checkBox || (node.className?.toString() == "android.widget.CheckBox" && node.isEnabled)) &&
                    listOfNotNull(node.text, node.contentDescription, node.hintText).any { matches(it.toString()) }
            }
            if (target != null) {
                ui.waitForIdle(100, 2000)
                if (!target.refresh()) continue
                if (target.isVisibleToUser && !Rect().also(target::getBoundsInScreen).isEmpty) return target
                target.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.id)
            }
            changes.tryAcquire(100, TimeUnit.MILLISECONDS)
        } while (SystemClock.elapsedRealtime() < end)
        val controls = listOf("Save check-in", "Saving…", "Retry save", "Done", "I’ve read this alert", "Quick check-in",
            "Save to selected file", "Stop & review", "Hold to talk or tap to record", "Discard", "Cancel",
            "Start privately", "Verify and continue", "Skip for now", "Continue to Today", "Sign out",
            "Account & privacy", "Phone reminders and haptics", "Get urgent help", "Close", "Try again")
        val present = controls.filter { InstalledControls.action(ui, app, it) != null }
        error("Unavailable: $label. Visible controls $present")
    }

    protected fun activate(node: AccessibilityNodeInfo) {
        if (!reader) return InstalledControls.tap(ui, node)
        check(node.isAccessibilityFocused ||
            node.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS)
        ) { "Unavailable: accessibility focus on ${node.className}" }
        check(node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
            "Unavailable: accessibility activation on ${node.className}"
        }
    }

    protected fun tap(label: String) = activate(visible(label, true))

    protected fun pair() {
        tap("Start privately")
        tap("Choose a test identity")
        tap("June")
        tap("Verify and continue")
        // Verify that the whole setup control is inside the visible app window.
        var choice: AccessibilityNodeInfo? = null
        waitForChange(SystemClock.elapsedRealtime() + 8000, "visible setup choice") {
            val skip = InstalledControls.action(ui, app, "Skip for now")
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
            val root = ui.rootInActiveWindow
            if (skip != null && root != null) {
                ui.waitForIdle(100, 2000)
                if (skip.refresh() && skip.isVisibleToUser && skip.isEnabled) {
                    val bounds = Rect().also(skip::getBoundsInScreen)
                    if (!bounds.isEmpty && Rect().also(root::getBoundsInScreen).contains(bounds)) {
                        choice = skip
                        return@waitForChange true
                    }
                }
            }
            InstalledControls.find(ui, app) { it.text?.toString() == "Sign out" }
                ?.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.id)
            false
        }
        activate(requireNotNull(choice))
    }

    protected fun leave() {
        tap("Account & privacy")
        tap("Sign out")
        tap("Confirm sign out")
        visible("Start privately", true)
    }
}
