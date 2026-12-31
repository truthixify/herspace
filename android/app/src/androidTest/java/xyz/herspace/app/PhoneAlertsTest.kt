package xyz.herspace.app

import android.app.ActivityManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.test.platform.app.InstrumentationRegistry
import com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneAlertsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun checksOnlyAnExistingTimerAndDoesNotRecreateACancelledOne() {
        val id = kotlin.random.Random.nextInt(1, Int.MAX_VALUE)
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        val target = Intent(context, TimedNotificationPublisher::class.java)
        assertFalse(PhoneAlerts.hasRequest(context, id))
        assertFalse(PhoneAlerts.hasRequest(context, id))
        val request = PendingIntent.getBroadcast(context, id, target, flags)
        try {
            assertTrue(PhoneAlerts.hasRequest(context, id))
            assertFalse(PhoneAlerts.hasRequest(context, id + 1))
        } finally {
            request.cancel()
        }
        assertFalse(PhoneAlerts.hasRequest(context, id))
    }

    @Test fun readsSystemAndChannelStateWithoutCreatingPermissions() {
        val manager = context.getSystemService(NotificationManager::class.java)
        val power = context.getSystemService(PowerManager::class.java)
        val activities = context.getSystemService(ActivityManager::class.java)
        val channel = manager.getNotificationChannel(PhoneAlerts.reminders)
        val snapshot = PhoneAlerts.read(context)
        assertEquals(manager.areNotificationsEnabled(), snapshot.getBoolean("notifications"))
        assertEquals(power.isPowerSaveMode, snapshot.getBoolean("batterySaver"))
        assertEquals(Build.VERSION.SDK_INT >= 28 && activities.isBackgroundRestricted, snapshot.getBoolean("restricted"))
        assertEquals(channel?.importance == NotificationManager.IMPORTANCE_NONE, snapshot.getBoolean("remindersMuted"))
        assertEquals(channel?.importance, manager.getNotificationChannel(PhoneAlerts.reminders)?.importance)
        assertFalse(snapshot.has("address"))
        val arguments = InstrumentationRegistry.getArguments()
        for (name in listOf("notifications", "restricted", "batterySaver")) {
            arguments.getString(name)?.let { expected ->
                assertEquals(name, expected.toBooleanStrict(), snapshot.getBoolean(name))
            }
        }
    }

    @Test fun opensOnlyHerSpaceSystemDestinations() {
        val app = PhoneAlerts.settings(context, "app")
        assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app.action)
        assertEquals("package:" + context.packageName, app.dataString)
        for (target in listOf("alerts", "reminders", "updates")) {
            val intent = PhoneAlerts.settings(context, target)
            assertEquals(context.packageName, intent.getStringExtra(Settings.EXTRA_APP_PACKAGE))
            if (target == "alerts") {
                assertEquals(Settings.ACTION_APP_NOTIFICATION_SETTINGS, intent.action)
                assertFalse(intent.hasExtra(Settings.EXTRA_CHANNEL_ID))
            } else {
                assertEquals(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS, intent.action)
                assertEquals(if (target == "reminders") "default" else "herspace_updates",
                    intent.getStringExtra(Settings.EXTRA_CHANNEL_ID))
            }
        }
        for (target in listOf(null, "", "https://example.invalid", "package:other"))
            assertTrue(runCatching { PhoneAlerts.settings(context, target) }.isFailure)
    }
}
