package xyz.herspace.app

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import com.capacitorjs.plugins.localnotifications.NotificationStorage
import com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.junit.Test

class ReminderActionsTest {
    private val test = InstrumentationRegistry.getInstrumentation()
    private val context = test.targetContext
    private val ui = test.uiAutomation
    private val changes = Semaphore(0)
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val records = NotificationStorage(context)

    private fun status(message: String) = test.sendStatus(2, Bundle().apply {
        putString("stream", "HerSpace reminders $message\n")
    })

    private fun waitUntil(label: String, timeout: Long, ready: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + timeout
        do {
            changes.drainPermits()
            if (Build.VERSION.SDK_INT >= 33) ui.clearCache()
            if (ready()) return
            changes.tryAcquire(150, TimeUnit.MILLISECONDS)
        } while (SystemClock.elapsedRealtime() < until)
        status("active app window " + (ui.rootInActiveWindow?.packageName?.toString() == context.packageName))
        error("Unavailable: $label")
    }

    private fun activate(label: String, deadline: Long = 8000) {
        waitUntil(label, deadline) {
            val node = InstalledControls.action(ui, context.packageName, label) ?: return@waitUntil false
            ui.waitForIdle(100, 2000)
            if (!node.refresh() || !node.isVisibleToUser || !node.isEnabled) return@waitUntil false
            InstalledControls.tap(ui, node)
            true
        }
        status("activated $label")
    }

    private fun revealExit() {
        fun scroll(node: AccessibilityNodeInfo): Boolean {
            for (index in 0 until node.childCount) {
                if (scroll(node.getChild(index) ?: continue)) return true
            }
            return node.isScrollable && node.isVisibleToUser &&
                node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
        }
        waitUntil("account controls", 8000) {
            InstalledControls.action(ui, context.packageName, "Close") != null
        }
        waitUntil("visible sign-out", 8000) {
            ui.waitForIdle(100, 2000)
            if (InstalledControls.action(ui, context.packageName, "Sign out") != null) return@waitUntil true
            val root = ui.rootInActiveWindow ?: return@waitUntil false
            if (root.packageName?.toString() == context.packageName) scroll(root)
            false
        }
    }

    private fun notices(): Set<Int> = manager.activeNotifications
        .filter { it.id > 0 && it.tag == null }.map { it.id }.toSet()

    private fun pending() = records.getSavedNotificationIds().map { it.toInt() }
        .filter { PhoneAlerts.hasRequest(context, it) }

    private fun dropOneAlarm(id: Int) {
        val flags = PendingIntent.FLAG_NO_CREATE or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        val intent = Intent(context, TimedNotificationPublisher::class.java)
        val alarm = requireNotNull(PendingIntent.getBroadcast(context, id, intent, flags))
        context.getSystemService(AlarmManager::class.java).cancel(alarm)
        alarm.cancel()
        check(!PhoneAlerts.hasRequest(context, id))
        check(id.toString() in records.getSavedNotificationIds())
    }

    @Test fun snoozeAndComplete() {
        check(context.packageName == "xyz.herspace.app.development")
        check(Build.HARDWARE in setOf("ranchu", "goldfish"))
        check(manager.areNotificationsEnabled() && notices().isEmpty())
        ui.setOnAccessibilityEventListener { if (it.packageName == context.packageName) changes.release() }
        try {
            test.startActivitySync(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            activate("Start privately")
            activate("Choose a test identity")
            activate("June")
            activate("Verify and continue")
            activate("Phone reminders and haptics")
            activate("Allow phone reminders")
            waitUntil("initial alarm registrations", 8000) { pending().size == 60 }
            val scheduled = pending().toSet()
            activate("Close")
            waitUntil("two OS deliveries", 120000) { notices().size == 2 }
            val initial = notices()
            status("visible 2")
            activate("Snooze for 30 minutes", 60000)
            waitUntil("only the other notice", 8000) { notices().let { it.size == 1 && initial.containsAll(it) } }
            status("visible 1")
            activate("Mark as done")
            waitUntil("retired alert", 8000) { notices().isEmpty() }
            status("visible 0")
            activate("Phone reminders and haptics")
            waitUntil("replenished registrations", 8000) { pending().size == 60 }
            val remaining = pending()
            dropOneAlarm(remaining.last())
            activate("Turn off phone reminders")
            waitUntil("no retained reboot records", 8000) { records.getSavedNotificationIds().isEmpty() }
            check((scheduled + remaining).none { PhoneAlerts.hasRequest(context, it) })
            status("registered 0 stored 0")
            activate("Close")
            activate("Account & privacy")
            revealExit()
            activate("Sign out")
            activate("Confirm sign out")
            waitUntil("sign-in screen", 8000) {
                InstalledControls.action(ui, context.packageName, "Start privately") != null
            }
        } finally {
            ui.setOnAccessibilityEventListener(null)
        }
    }
}
