package xyz.herspace.app

import android.animation.ValueAnimator
import android.app.Activity
import android.app.Application
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.ViewTreeObserver
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.TextView
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.junit.Test

class InterruptedOpeningTest {
    private fun checkDots(activity: MainActivity) {
        val test = InstrumentationRegistry.getInstrumentation()
        lateinit var label: TextView
        val complete = CountDownLatch(1)
        val frames = mutableListOf<Int>()
        val widths = mutableSetOf<Int>()
        val animated = ValueAnimator.areAnimatorsEnabled()
        val draw = ViewTreeObserver.OnPreDrawListener {
            val text = label.text
            widths.add(label.width)
            if (animated && text is Spanned) {
                val hidden = text.getSpans(0, text.length, ForegroundColorSpan::class.java)
                    .singleOrNull { it.foregroundColor == Color.TRANSPARENT }
                val dots = if (hidden == null) 3 else 3 - (text.length - text.getSpanStart(hidden))
                if (frames.lastOrNull() != dots) frames.add(dots)
                if (frames.takeLast(3) == listOf(1, 2, 3)) complete.countDown()
            } else if (!animated && text.toString() == activity.getString(R.string.opening_label)) {
                complete.countDown()
            }
            true
        }
        test.runOnMainSync {
            label = activity.findViewById(R.id.opening_label)
            label.viewTreeObserver.addOnPreDrawListener(draw)
            label.invalidate()
        }
        try {
            check(complete.await(5, TimeUnit.SECONDS)) { "Missing opening dot sequence" }
        } finally {
            test.runOnMainSync { label.viewTreeObserver.removeOnPreDrawListener(draw) }
        }
        test.runOnMainSync {
            check(widths.single() > 0)
            if (animated) check(label.contentDescription == activity.getString(R.string.opening_label))
        }
    }

    @Test fun keepsRetryThroughBackgroundAndRecoversWithoutExtraHelp() {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val app = context.packageName
        check(Build.HARDWARE in setOf("ranchu", "goldfish") && app == "xyz.herspace.app.debug")
        val application = context.applicationContext as Application
        val home = CountDownLatch(1)
        var first: MainActivity? = null
        val lifecycle = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                if (first != null || activity !is MainActivity) return
                first = activity
                activity.bridge.webView.apply {
                    stopLoading()
                    settings.javaScriptEnabled = false
                    loadUrl("about:blank")
                }
            }
            override fun onActivityStopped(activity: Activity) {
                if (activity === first) home.countDown()
            }
            override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        }
        val ui = test.uiAutomation
        val changes = Semaphore(0)
        fun visible(label: String, action: Boolean = false): AccessibilityNodeInfo {
            val deadline = SystemClock.elapsedRealtime() + 8000
            do {
                changes.drainPermits()
                if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
                InstalledControls.find(ui, app) { item ->
                    item.isVisibleToUser && (!action || item.isClickable && item.isEnabled) &&
                        (item.text?.toString()?.contains(label) == true || item.contentDescription == label)
                }?.let { return it }
                changes.tryAcquire(100, TimeUnit.MILLISECONDS)
            } while (SystemClock.elapsedRealtime() < deadline)
            error("The opening screen did not expose $label")
        }
        fun checkRecovery() {
            val button = visible(context.getString(R.string.try_again), true)
            check(button.className == "android.widget.Button")
            val status = visible("Opening HerSpace…")
            check(!status.isClickable)
            check(InstalledControls.find(ui, app) { item ->
                item.isVisibleToUser && item.text?.contains("Connecting…") == true
            } == null)
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
        }
        application.registerActivityLifecycleCallbacks(lifecycle)
        ui.setOnAccessibilityEventListener { if (it.packageName == app) changes.release() }
        try {
            val open = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val activity = test.startActivitySync(open) as MainActivity
            check(activity === first)
            checkRecovery()
            checkDots(activity)
            visible(context.getString(R.string.try_again), true)
            context.startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            check(home.await(5, TimeUnit.SECONDS))
            context.startActivity(open)
            checkRecovery()
            check(!activity.isDestroyed)
            InstalledControls.tap(ui, visible(context.getString(R.string.try_again), true))
            visible("Why can’t I sign in?", true)
            check(activity.isDestroyed)
            check(InstalledControls.action(ui, app, "Get urgent help") == null)
        } finally {
            ui.setOnAccessibilityEventListener(null)
            application.unregisterActivityLifecycleCallbacks(lifecycle)
        }
    }
}
