package xyz.herspace.app

import android.app.ActivityManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher
import com.getcapacitor.JSObject

object PhoneAlerts {
    // Capacitor Local Notifications uses this channel when a reminder has no sound override.
    const val reminders = "default"
    const val updates = "herspace_updates"

    fun hasRequest(context: Context, id: Int): Boolean {
        require(id > 0)
        // Match the explicit receiver and identity flags used by Capacitor's one-shot timer.
        val flags = PendingIntent.FLAG_NO_CREATE or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        val target = Intent(context, TimedNotificationPublisher::class.java)
        return PendingIntent.getBroadcast(context, id, target, flags) != null
    }

    fun read(context: Context): JSObject {
        val notifications = context.getSystemService(NotificationManager::class.java)
        val power = context.getSystemService(PowerManager::class.java)
        val restricted = Build.VERSION.SDK_INT >= 28 &&
            context.getSystemService(ActivityManager::class.java).isBackgroundRestricted
        fun muted(channel: String) =
            notifications.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE

        return JSObject()
            .put("notifications", notifications.areNotificationsEnabled())
            .put("remindersMuted", muted(reminders))
            .put("updatesMuted", BuildConfig.REMOTE_DELIVERY && muted(updates))
            .put("batterySaver", power.isPowerSaveMode)
            .put("restricted", restricted)
    }

    fun settings(context: Context, target: String?): Intent = when (target) {
        "alerts" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        "reminders", "updates" -> Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            .putExtra(Settings.EXTRA_CHANNEL_ID, if (target == "reminders") reminders else updates)
        "app" -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
        else -> throw IllegalArgumentException("Unknown phone setting.")
    }
}
