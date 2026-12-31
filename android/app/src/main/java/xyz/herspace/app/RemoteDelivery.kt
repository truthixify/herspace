package xyz.herspace.app

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.google.firebase.FirebaseApp
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class HerSpaceApp : Application() {
    override fun onCreate() {
        super.onCreate()
        if (RemoteDelivery.enabled(this)) RemoteDelivery.start(this)
    }
}

class DeliveryService : FirebaseMessagingService() {
    override fun onRegistered(installationId: String) {
        RemoteDelivery.changed(this, installationId)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        if (RemoteDelivery.enabled(this)) RemoteDelivery.receive(message.data["reference"], false)
    }

    override fun onDeletedMessages() {
        if (RemoteDelivery.enabled(this)) RemoteDelivery.receive(null, false)
    }
}

object RemoteDelivery {
    private const val channel = PhoneAlerts.updates
    private val main = Handler(Looper.getMainLooper())
    private val valid = Regex("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}")
    private var generation = 0
    private var address: String? = null
    var signal: ((JSObject) -> Unit)? = null

    private fun settings(context: Context) =
        context.getSharedPreferences("delivery", Context.MODE_PRIVATE)

    fun enabled(context: Context) =
        BuildConfig.REMOTE_DELIVERY && settings(context).getBoolean("enabled", false)

    fun start(context: Context): Boolean = try {
        if (FirebaseApp.getApps(context).isEmpty()) FirebaseApp.initializeApp(context)
        FirebaseApp.getApps(context).isNotEmpty()
    } catch (_: Exception) { false }

    fun changed(context: Context, fid: String) {
        main.post {
            if (enabled(context) && address != null && address != fid) {
                address = fid
                signal?.invoke(JSObject().put("event", "changed"))
            }
        }
    }

    fun receive(reference: String?, opened: Boolean) {
        val data = JSObject().put("event", if (opened) "opened" else "observed")
        if (reference != null && valid.matches(reference)) data.put("reference", reference)
        main.post { signal?.invoke(data) }
    }

    fun opened(intent: Intent?) {
        val ref = intent?.getStringExtra("reference") ?: return
        if (valid.matches(ref)) {
            intent.removeExtra("reference")
            receive(ref, true)
        }
    }

    fun register(context: Context, call: PluginCall, readable: () -> Boolean) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!BuildConfig.REMOTE_DELIVERY || !readable()) {
            call.reject("Remote updates are unavailable on this installation.")
            return
        }
        manager.createNotificationChannel(NotificationChannel(channel, "HerSpace updates", NotificationManager.IMPORTANCE_DEFAULT))
        if (!manager.areNotificationsEnabled() || manager.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE) {
            call.resolve(JSObject().put("muted", true))
            return
        }
        if (!start(context) || !settings(context).edit().putBoolean("enabled", true).commit()) {
            call.reject("Could not start device registration.")
            return
        }
        val turn = ++generation
        val failed = { call.reject("Device registration is unavailable.") }
        FirebaseMessaging.getInstance().register().addOnCompleteListener { registered ->
            if (!registered.isSuccessful || !readable() || turn != generation) {
                failed()
            } else {
                FirebaseInstallations.getInstance().id.addOnCompleteListener { result ->
                    if (!result.isSuccessful || !readable() || turn != generation) {
                        failed()
                    } else {
                        address = result.result
                        call.resolve(JSObject().put("address", result.result))
                    }
                }
            }
        }
    }

    fun stop(context: Context) {
        generation++
        address = null
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.activeNotifications.filter { it.notification.channelId == channel }.forEach { manager.cancel(it.tag, it.id) }
        if (!enabled(context)) return
        settings(context).edit().remove("enabled").apply()
        if (!start(context)) return
        val turn = generation
        FirebaseMessaging.getInstance().unregister().addOnCompleteListener {
            if (turn == generation && !enabled(context)) FirebaseInstallations.getInstance().delete()
        }
    }
}
