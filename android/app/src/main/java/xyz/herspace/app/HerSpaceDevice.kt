package xyz.herspace.app

import android.app.Activity
import androidx.activity.result.ActivityResult
import com.getcapacitor.annotation.ActivityCallback
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.media.AudioManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "HerSpaceDevice")
class HerSpaceDevice : Plugin() {
    private val session by lazy { ProtectedStore(context, "session") }

    private val file by lazy { ProtectedStore(context, "drafts") }
    private val guard by lazy { PrivacyGuard(activity as MainActivity) { notifyListeners("privacyChanged", JSObject()) } }

    override fun handleOnPause() = guard.cover()
    override fun handleOnStop() = guard.suspendApp()
    override fun handleOnResume() = guard.resume()

    @PluginMethod
    fun privacy(call: PluginCall) = activity.runOnUiThread { call.resolve(guard.state()) }

    @PluginMethod
    fun uncover(call: PluginCall) = activity.runOnUiThread { guard.reveal(call) }

    @PluginMethod
    fun authenticate(call: PluginCall) = activity.runOnUiThread {
        guard.authenticate(call) { intent -> startActivityForResult(call, intent, "credentialResult") }
    }

    @ActivityCallback
    private fun credentialResult(call: PluginCall?, result: ActivityResult) {
        guard.finish(call, result.resultCode == Activity.RESULT_OK)
    }

    @PluginMethod
    fun drafts(call: PluginCall) = activity.runOnUiThread {
        if (!guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            val result = JSObject()
            file.read()?.let { result.put("value", it) }
            call.resolve(result)
        } catch (_: Exception) {
            call.reject("Protected drafts are unavailable.")
        }
    }

    @PluginMethod
    fun saveDrafts(call: PluginCall) = activity.runOnUiThread {
        val value = call.getString("value")
        if (value != null && !guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            file.write(value)
            call.resolve()
        } catch (_: Exception) {
            call.reject("Check available space on this phone.")
        }
    }

    private val changes = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED -> notifyListeners("zoneChanged", JSObject())
                AudioManager.ACTION_AUDIO_BECOMING_NOISY -> notifyListeners("interrupted", JSObject())
            }
        }
    }

    override fun load() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_TIMEZONE_CHANGED)
            addAction(Intent.ACTION_TIME_CHANGED)
            addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        }
        ContextCompat.registerReceiver(context, changes, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun handleOnDestroy() {
        guard.cancel()
        context.unregisterReceiver(changes)
    }

    @PluginMethod
    fun tactile(call: PluginCall) {
        val enabled = Settings.System.getInt(context.contentResolver, Settings.System.HAPTIC_FEEDBACK_ENABLED, 0)
        call.resolve(JSObject().put("enabled", enabled == 1))
    }

    @PluginMethod
    fun open(call: PluginCall) = activity.runOnUiThread {
        if (!guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            val result = JSObject().put("debug", BuildConfig.DEBUG)
                .put("origin", config.getString("origin", ""))
                .put("approved", config.getString("approved", ""))
            session.read()?.let { result.put("session", it) }
            call.resolve(result)
        } catch (_: Exception) {
            call.reject("Unlock your phone to access protected storage.")
        }
    }

    @PluginMethod
    fun store(call: PluginCall) {
        try {
            session.write(call.getString("session"))
            call.resolve()
        } catch (_: Exception) {
            call.reject("The phone could not save this session securely.")
        }
    }

    @PluginMethod
    fun paint(call: PluginCall) {
        val dark = call.getBoolean("dark", false) == true
        activity.runOnUiThread {
            (activity as MainActivity).paintSurface(Color.parseColor(if (dark) "#161311" else "#f7f3ee"))
            call.resolve()
        }
    }
}
