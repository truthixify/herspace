package xyz.herspace.app

import android.app.Activity
import android.app.NotificationManager
import android.os.PowerManager
import androidx.activity.result.ActivityResult
import com.getcapacitor.annotation.ActivityCallback
import android.content.BroadcastReceiver
import android.content.res.Configuration
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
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
import com.getcapacitor.JSArray
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.getcapacitor.PermissionState

@CapacitorPlugin(
    name = "HerSpaceDevice",
    permissions = [Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO])]
)
class HerSpaceDevice : Plugin() {
    private val session by lazy { ProtectedStore(context, "session") }

    private val pendingAuth by lazy { ProtectedStore(context, "authorization") }
    private val file by lazy { ProtectedStore(context, "drafts") }
    private val guard by lazy { PrivacyGuard(activity as MainActivity) { notifyListeners("privacyChanged", JSObject()) } }

    private val approvedServices by lazy {
        (config.getString("approved", "").orEmpty().split(",") + config.getString("origin", "").orEmpty())
            .filter { it.isNotEmpty() }.toSet()
    }
    private val copies by lazy {
        CopyPicker(context.contentResolver, session, approvedServices) { guard.readable && guard.confirmed }
    }

    override fun handleOnPause() {
        guard.cover()
        capture.clear()
        clearReply()
        copies.interrupt()
    }

    @PluginMethod
    fun chooseCopy(call: PluginCall) = activity.runOnUiThread {
        copies.choose(call) { intent -> startActivityForResult(call, intent, "copyLocation") }
    }

    @ActivityCallback
    private fun copyLocation(call: PluginCall?, result: ActivityResult) {
        copies.result(call, if (result.resultCode == Activity.RESULT_OK) result.data?.data else null)
    }

    @PluginMethod
    fun selectedCopy(call: PluginCall) = copies.selected(call)

    @PluginMethod
    fun beginCopy(call: PluginCall) = copies.begin(call)

    @PluginMethod
    fun appendCopy(call: PluginCall) = copies.append(call)

    @PluginMethod
    fun finishCopy(call: PluginCall) = copies.finish(call)

    @PluginMethod
    fun discardCopy(call: PluginCall) = copies.discard(call)
    override fun handleOnStop() {
        guard.suspendApp()
        interrupt()
    }
    override fun handleOnResume() = guard.resume()

    @PluginMethod
    fun privacy(call: PluginCall) = activity.runOnUiThread { call.resolve(guard.state()) }

    @PluginMethod
    fun uncover(call: PluginCall) = activity.runOnUiThread {
        guard.reveal(call)
        startIfReady()
    }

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
    private val direct by lazy { VoiceCapture.supported() }
    private var audioOwner: CopyOwner? = null
    private fun currentOwner(): CopyOwner? = runCatching { CopyOwner.current(session.read(), approvedServices) }.getOrNull()
    private fun bindAudio(): Boolean {
        val authorized = currentOwner() ?: return false
        if (audioOwner != null && authorized != audioOwner) return false
        audioOwner = authorized
        return true
    }
    private var microphoneRequest: PluginCall? = null
    private var receivedPermission = false
    private val capture: VoiceCapture by lazy {
        VoiceCapture(context, {
            guard.readable && guard.confirmed && granted() && !audio.isMicrophoneMute &&
                !callInProgress() && audio.mode != AudioManager.MODE_IN_COMMUNICATION
        }, { notifyListeners("recordingUpdate", it) }, ::interrupt)
    }
    private fun granted() =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    @PluginMethod
    fun microphoneAccess(call: PluginCall) = activity.runOnUiThread {
        if (!direct || !guard.readable || !guard.confirmed || currentOwner() == null)
            return@runOnUiThread call.reject("Unlock this device first.")
        val state = when {
            granted() -> "granted"
            getPermissionState("microphone") == PermissionState.PROMPT -> "prompt"
            else -> "denied"
        }
        if (state != "prompt" || call.getBoolean("ask") != true)
            return@runOnUiThread call.resolve(JSObject().put("state", state))
        try {
            requestPermissionForAlias("microphone", call, "microphoneChoice")
        } catch (_: Exception) {
            call.reject("Microphone access unavailable.")
        }
    }

    @PermissionCallback
    private fun microphoneChoice(call: PluginCall?) {
        call?.resolve(JSObject().put("state", if (granted()) "granted" else "denied"))
    }

    private fun cancelRequest() {
        val pending = microphoneRequest
        microphoneRequest = null
        receivedPermission = false
        pending?.reject("Microphone access unavailable.")
    }

    private fun interrupt() {
        cancelRequest()
        capture.clear()
        clearReply()
        audioOwner = null
        notifyListeners("interrupted", JSObject())
    }

    private var reply: SpokenReply? = null
    private fun clearReply() {
        reply?.close()
        reply = null
    }

    @PluginMethod
    fun speechPart(call: PluginCall) = activity.runOnUiThread {
        val id = call.getString("id") ?: return@runOnUiThread call.reject("Missing reply.")
        if (reply != null && reply?.id != id) return@runOnUiThread call.reject("Reply changed.")
        try {
            require(Regex("[a-f0-9-]{36}").matches(id))
            val offset = requireNotNull(call.getInt("offset"))
            val size = requireNotNull(call.getInt("size"))
            if (reply == null) {
                require(offset == 0 && guard.readable && guard.confirmed && bindAudio())
                reply = SpokenReply(id, size, audio, {
                    guard.readable && guard.confirmed && microphoneRequest == null && !capture.busy &&
                        !callInProgress() && audio.mode != AudioManager.MODE_IN_COMMUNICATION
                }, { position ->
                    notifyListeners("speechUpdate", JSObject().put("id", id).put("positionMs", position))
                }, { success ->
                    if (reply?.id == id) {
                        reply = null
                        notifyListeners("speechUpdate", JSObject().put("id", id).put("ended", true).put("failed", !success))
                    }
                })
            }
            requireNotNull(reply).append(size, offset, requireNotNull(call.getString("data")))
            call.resolve()
        } catch (_: Exception) {
            clearReply()
            call.reject("Reply unavailable.")
        }
    }

    @PluginMethod
    fun playReply(call: PluginCall) = activity.runOnUiThread {
        val pending = reply
        if (pending == null || pending.id != call.getString("id"))
            return@runOnUiThread call.reject("Reply unavailable.")
        try {
            check(bindAudio())
            pending.play { started ->
                if (started) call.resolve() else call.reject("Could not play this reply.")
            }
        } catch (_: Exception) {
            clearReply()
            call.reject("Could not play this reply.")
        }
    }

    @PluginMethod
    fun stopReply(call: PluginCall) = activity.runOnUiThread {
        if (reply?.id == call.getString("id")) clearReply()
        call.resolve()
    }

    private fun startIfReady() {
        val pending = microphoneRequest ?: return
        if (!receivedPermission || !guard.readable || !guard.confirmed) return
        if (!bindAudio()) return cancelRequest()
        microphoneRequest = null
        receivedPermission = false
        capture.start(pending)
    }

    @PluginMethod
    fun beginRecording(call: PluginCall) = activity.runOnUiThread {
        if (!direct || !guard.readable || !guard.confirmed || microphoneRequest != null || !bindAudio())
            return@runOnUiThread call.reject("Unlock this phone first.")
        clearReply()
        if (granted()) return@runOnUiThread capture.start(call)
        microphoneRequest = call
        try {
            requestPermissionForAlias("microphone", call, "microphonePermission")
        } catch (_: Exception) {
            cancelRequest()
        }
    }

    @PermissionCallback
    private fun microphonePermission(call: PluginCall?) {
        if (call == null || call !== microphoneRequest) return
        if (!granted()) return cancelRequest()
        // Permission can return before the private view has been uncovered.
        receivedPermission = true
        startIfReady()
        if (microphoneRequest === call) main.postDelayed({
            if (microphoneRequest === call) cancelRequest()
        }, 5000)
    }

    @PluginMethod
    fun endRecording(call: PluginCall) = activity.runOnUiThread {
        if (!bindAudio()) {
            interrupt()
            return@runOnUiThread call.reject("Recording interrupted.")
        }
        capture.end(call)
    }

    @PluginMethod
    fun recordingPart(call: PluginCall) = activity.runOnUiThread { capture.read(call) }

    @PluginMethod
    fun discardRecording(call: PluginCall) = activity.runOnUiThread {
        val id = call.getString("id") ?: return@runOnUiThread call.reject("Missing input.")
        if (microphoneRequest?.getString("id") == id) cancelRequest()
        capture.clear(id)
        call.resolve()
    }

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
        val allowed = (canRequest || (!before && granted())) && guard.readable &&
            !audio.isMicrophoneMute && !callInProgress() && (!direct || audio.mode != AudioManager.MODE_IN_COMMUNICATION) &&
            (if (before) bindAudio() else audioOwner != null && currentOwner() == audioOwner)
        call.resolve(JSObject().put("allowed", allowed).put("capture", direct))
    }

    private val changes = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED -> notifyListeners("zoneChanged", JSObject())
                AudioManager.ACTION_AUDIO_BECOMING_NOISY, Intent.ACTION_SCREEN_OFF -> interrupt()
                PowerManager.ACTION_POWER_SAVE_MODE_CHANGED,
                NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED,
                NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED -> notifyListeners("alertSettingsChanged", JSObject())
            }
        }
    }

    override fun load() {
        RemoteDelivery.signal = { data -> notifyListeners("remoteUpdate", data, true) }
        RemoteDelivery.opened(activity.intent)
        devices = routing()
        audio.registerAudioDeviceCallback(routes, main)
        if (Build.VERSION.SDK_INT >= 31) {
            val calls = AudioManager.OnModeChangedListener { mode ->
                if (callInProgress() || direct && mode == AudioManager.MODE_IN_COMMUNICATION) interrupt()
            }
            audio.addOnModeChangedListener(context.mainExecutor, calls)
            unsubscribe = { audio.removeOnModeChangedListener(calls) }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_TIMEZONE_CHANGED)
            addAction(Intent.ACTION_TIME_CHANGED)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
            if (Build.VERSION.SDK_INT >= 28) {
                addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED)
                addAction(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED)
            }
            addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        }
        ContextCompat.registerReceiver(context, changes, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun handleOnNewIntent(intent: Intent) = RemoteDelivery.opened(intent)

    @PluginMethod
    fun alertSettings(call: PluginCall) = activity.runOnUiThread {
        if (!guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            call.resolve(PhoneAlerts.read(context))
        } catch (_: Exception) {
            call.reject("Could not check Android settings.")
        }
    }

    @PluginMethod
    fun pendingAlerts(call: PluginCall) {
        val ids = call.getArray("ids")
        if (ids == null || ids.length() > 60) return call.reject("Check the reminder list.")
        try {
            val found = JSArray()
            for (index in 0 until ids.length()) {
                val id = ids.get(index) as? Int ?: return call.reject("Check the reminder number.")
                if (PhoneAlerts.hasRequest(context, id)) found.put(id)
            }
            call.resolve(JSObject().put("ids", found))
        } catch (_: Exception) {
            call.reject("Unable to confirm scheduled reminders.")
        }
    }

    @PluginMethod
    fun openAlertSettings(call: PluginCall) = activity.runOnUiThread {
        if (!guard.readable) return@runOnUiThread call.reject("Unlock this phone first.")
        try {
            activity.startActivity(PhoneAlerts.settings(context, call.getString("target")))
            call.resolve()
        } catch (_: Exception) {
            call.reject("Open Android Settings and choose Apps, then HerSpace.")
        }
    }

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
        cancelRequest()
        capture.clear()
        clearReply()
        guard.cancel()
        copies.close()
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
            val origin = requireNotNull(call.getString("origin"))
            val ticket = requireNotNull(call.getString("ticket"))
            check(guard.readable && !config.getString("linkOrigin", "").isNullOrBlank())
            require(origin in approvedServices && origin.startsWith("https://") && Regex("[a-zA-Z0-9_-]{43}").matches(ticket))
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
            copies.sessionChanged()
            activity.runOnUiThread {
                if (audioOwner != null && audioOwner != currentOwner()) interrupt()
                call.resolve()
            }
        } catch (_: Exception) {
            call.reject("The phone could not save this session securely.")
        }
    }

    private fun display(): JSObject {
        val mode = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        return JSObject()
            .put("scale", bridge.webView.settings.textZoom / 100.0)
            .put("dark", mode == Configuration.UI_MODE_NIGHT_YES)
    }

    override fun handleOnConfigurationChanged(newConfig: Configuration) {
        val host = activity as MainActivity
        guard.refreshCover()
        bridge.webView.post {
            if (host.bridge === bridge && !host.isDestroyed) notifyListeners("displayChanged", display())
        }
    }

    @PluginMethod
    fun paint(call: PluginCall) {
        activity.runOnUiThread {
            val host = activity as MainActivity
            if (host.bridge !== bridge) return@runOnUiThread call.reject("Reopen HerSpace and try again.")
            host.paintSurface(host.getColor(R.color.canvas))
            call.resolve(display())
        }
    }
}
