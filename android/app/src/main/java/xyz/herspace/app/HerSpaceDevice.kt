package xyz.herspace.app

import android.app.Activity
import androidx.activity.result.ActivityResult
import com.getcapacitor.annotation.ActivityCallback
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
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

    private val pendingAuth by lazy { ProtectedStore(context, "authorization") }
    private val file by lazy { ProtectedStore(context, "drafts") }
    private val guard by lazy { PrivacyGuard(activity as MainActivity) { notifyListeners("privacyChanged", JSObject()) } }

    override fun handleOnPause() = guard.cover()
    override fun handleOnStop() {
        guard.suspendApp()
        interrupt()
    }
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

    private val audio by lazy { context.getSystemService(AudioManager::class.java) }
    private val main = Handler(Looper.getMainLooper())
    private val interrupt = { notifyListeners("interrupted", JSObject()) }
    private fun callInProgress() = audio.mode == AudioManager.MODE_IN_CALL || audio.mode == AudioManager.MODE_RINGTONE

    private var devices = emptySet<Int>()
    private fun routing() = audio.getDevices(AudioManager.GET_DEVICES_ALL).map { it.id }.toSet()

    private val routes = object : AudioDeviceCallback() {
        private fun update() {
            val current = routing()
            if (devices != current) interrupt()
            devices = current
        }
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = update()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = update()
    }
    private var unsubscribe: (() -> Unit)? = null

    @PluginMethod
    fun voiceReady(call: PluginCall) = activity.runOnUiThread {
        val before = call.getBoolean("before") == true
        val canRequest = before && audio.mode != AudioManager.MODE_IN_COMMUNICATION
        val granted = !before && ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val allowed = (canRequest || granted) && guard.readable && !audio.isMicrophoneMute && !callInProgress()
        call.resolve(JSObject().put("allowed", allowed))
    }

    private val changes = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED -> notifyListeners("zoneChanged", JSObject())
                AudioManager.ACTION_AUDIO_BECOMING_NOISY, Intent.ACTION_SCREEN_OFF -> interrupt()
            }
        }
    }

    override fun load() {
        RemoteDelivery.signal = { data -> notifyListeners("remoteUpdate", data, true) }
        RemoteDelivery.opened(activity.intent)
        devices = routing()
        audio.registerAudioDeviceCallback(routes, main)
        if (Build.VERSION.SDK_INT >= 31) {
            val calls = AudioManager.OnModeChangedListener { if (callInProgress()) interrupt() }
            audio.addOnModeChangedListener(context.mainExecutor, calls)
            unsubscribe = { audio.removeOnModeChangedListener(calls) }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_TIMEZONE_CHANGED)
            addAction(Intent.ACTION_TIME_CHANGED)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        }
        ContextCompat.registerReceiver(context, changes, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun handleOnNewIntent(intent: Intent) = RemoteDelivery.opened(intent)

    @PluginMethod
    fun remoteAddress(call: PluginCall) = activity.runOnUiThread {
        try {
            RemoteDelivery.register(context, call) { guard.readable }
        } catch (_: Exception) {
            call.reject("Registration could not be confirmed.")
        }
    }

    @PluginMethod
    fun stopRemote(call: PluginCall) = activity.runOnUiThread {
        try {
            RemoteDelivery.stop(context)
            call.resolve()
        } catch (_: Exception) {
            call.reject("Could not remove system registration.")
        }
    }

    override fun handleOnDestroy() {
        RemoteDelivery.signal = null
        guard.cancel()
        audio.unregisterAudioDeviceCallback(routes)
        unsubscribe?.invoke()
        context.unregisterReceiver(changes)
    }

    @PluginMethod
    fun tactile(call: PluginCall) {
        val enabled = Settings.System.getInt(context.contentResolver, Settings.System.HAPTIC_FEEDBACK_ENABLED, 0)
        call.resolve(JSObject().put("enabled", enabled == 1))
    }

    @PluginMethod
    fun authorization(call: PluginCall) = activity.runOnUiThread {
        if (!guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            val result = JSObject()
            pendingAuth.read()?.let { result.put("value", it) }
            call.resolve(result)
        } catch (_: Exception) { call.reject("Could not open the sign-in request.") }
    }

    @PluginMethod
    fun saveAuthorization(call: PluginCall) = activity.runOnUiThread {
        val value = call.getString("value")
        if (value != null && (!guard.readable || value.toByteArray().size > 2048))
            return@runOnUiThread call.reject("Cannot protect the request on this device.")
        try {
            pendingAuth.write(value)
            call.resolve()
        } catch (_: Exception) { call.reject("Could not protect the sign-in request.") }
    }

    @PluginMethod
    fun openIdentity(call: PluginCall) = activity.runOnUiThread {
        try {
            val approved = config.getString("approved", "").orEmpty().split(",") + config.getString("origin", "").orEmpty()
            val origin = requireNotNull(call.getString("origin"))
            val ticket = requireNotNull(call.getString("ticket"))
            check(guard.readable && !config.getString("linkOrigin", "").isNullOrBlank())
            require(origin in approved && origin.startsWith("https://") && Regex("[a-zA-Z0-9_-]{43}").matches(ticket))
            val endpoint = if (call.getBoolean("box") == true) "box" else "identity"
            val target = android.net.Uri.parse("$origin/api/$endpoint/open?ticket=$ticket")
            activity.startActivity(Intent(Intent.ACTION_VIEW, target).addCategory(Intent.CATEGORY_BROWSABLE))
            call.resolve()
        } catch (_: Exception) { call.reject("Could not open your browser.") }
    }

    @PluginMethod
    fun open(call: PluginCall) = activity.runOnUiThread {
        if (!guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            val result = JSObject().put("debug", BuildConfig.DEBUG)
                .put("remote", BuildConfig.REMOTE_DELIVERY)
                .put("origin", config.getString("origin", ""))
                .put("linkOrigin", config.getString("linkOrigin", ""))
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
