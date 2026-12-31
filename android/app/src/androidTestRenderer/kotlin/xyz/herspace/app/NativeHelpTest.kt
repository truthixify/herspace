package xyz.herspace.app

import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.webkit.WebView
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.junit.Test

class NativeHelpTest {
    @Test fun opensGuidanceWithoutAWorkingRenderer() {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val app = context.packageName
        check(Build.HARDWARE in setOf("ranchu", "goldfish") && Build.VERSION.SDK_INT >= 29)
        check(app == "xyz.herspace.app.debug")
        // WebView.disableWebView() applies to the entire test process.
        val unavailable = requireNotNull(InstrumentationRegistry.getArguments().getString("noWebView"))
            .toBooleanStrict()
        val ui = test.uiAutomation
        val changes = Semaphore(0)
        ui.setOnAccessibilityEventListener { if (it.packageName == app) changes.release() }
        fun await(label: String, match: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
            val end = SystemClock.elapsedRealtime() + 8000
            do {
                changes.drainPermits()
                if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
                val root = ui.rootInActiveWindow
                if (root?.packageName?.toString() == app) {
                    root.findAccessibilityNodeInfosByText(label)
                        .firstOrNull { it.isVisibleToUser && match(it) }?.let { return it }
                    InstalledControls.action(ui, app, label)?.takeIf(match)?.let { return it }
                }
                changes.tryAcquire(100, TimeUnit.MILLISECONDS)
            } while (SystemClock.elapsedRealtime() < end)
            error("Expected a visible $label")
        }
        fun tap(label: String) {
            val target = await(label) { it.isClickable && it.isEnabled }
            ui.waitForIdle(100, 2000)
            check(target.refresh() && target.isVisibleToUser)
            InstalledControls.tap(ui, target)
        }
        try {
            if (unavailable) test.runOnMainSync { WebView.disableWebView() }
            val activity = test.startActivitySync(
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ) as MainActivity
            if (!unavailable) {
                await("Why can’t I sign in?") { it.isClickable }
                test.runOnMainSync { check(activity.bridge.webView.webViewRenderProcess?.terminate() == true) }
            }
            await(context.getString(R.string.cannot_open)) { it.className == "android.widget.TextView" }
            await(context.getString(R.string.urgent_summary)) { true }
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
            tap(context.getString(R.string.try_again))
            await(if (unavailable) context.getString(R.string.cannot_open) else "Why can’t I sign in?") {
                activity.isDestroyed && (unavailable || it.isClickable)
            }
        } finally {
            ui.setOnAccessibilityEventListener(null)
        }
    }
}
