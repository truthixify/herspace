package xyz.herspace.app

import android.app.KeyguardManager
import android.content.Context
import android.graphics.Color
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall

class PrivacyGuard(private val host: MainActivity, private val changed: () -> Unit) {
    private val options = host.getSharedPreferences("privacy", Context.MODE_PRIVATE)
    private val keyguard = host.getSystemService(KeyguardManager::class.java)
    private val delay: Int get() = options.getInt("delay", -1)
    @Volatile private var locked = delay >= 0
    @Volatile private var active = false
    private var verified = false
    @Volatile private var checkSession = false
    private var generation = 0
    private var backgroundAt: Long? = null
    private var challenge: PluginCall? = null
    private var cancellation: CancellationSignal? = null
    @Volatile private var shield: TextView? = null
    val readable: Boolean get() = active && !locked
    val confirmed: Boolean get() = !checkSession && shield == null

    fun cover() {
        active = false
        if (challenge == null) {
            verified = false
            backgroundAt = SystemClock.elapsedRealtime()
            checkSession = true
        }
        generation++
        // The opaque opening screen already covers the WebView until reveal succeeds.
        if (shield == null && !host.showingOpening) {
            val content = host.findViewById<ViewGroup>(android.R.id.content)
            host.bridge.webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            val overlay = TextView(host).apply {
                text = "HerSpace"
                gravity = Gravity.CENTER
                isClickable = true
                isFocusable = true
            }
            content.addView(overlay, -1, -1)
            shield = overlay
        }
        refreshCover()
        changed()
    }

    fun refreshCover() {
        val overlay = shield ?: return
        val canvas = host.getColor(R.color.canvas)
        overlay.setBackgroundColor(canvas)
        overlay.setTextColor(if (Color.luminance(canvas) > 0.5f) Color.BLACK else Color.WHITE)
        overlay.textSize = 28f
    }

    fun suspendApp() {
        verified = false
        if (backgroundAt == null) backgroundAt = SystemClock.elapsedRealtime()
        checkSession = true
    }

    fun resume() {
        refreshCover()
        val start = backgroundAt
        if (start != null && delay >= 0 && SystemClock.elapsedRealtime() - start >= delay * 1000L) {
            locked = true
        }
        backgroundAt = null
        active = true
        generation++
        changed()
    }

    fun reveal(call: PluginCall) {
        val privateView = call.getBoolean("privateView") == true
        val web = host.bridge?.webView
        val allowed = web != null && call.getInt("generation") == generation && active && (!privateView || !locked)
        if (allowed) {
            if (privateView) checkSession = false
            shield?.let { (it.parent as? ViewGroup)?.removeView(it) }
            host.finishOpening()
            web.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
            shield = null
        }
        call.resolve(JSObject().put("shown", allowed))
    }

    @Suppress("DEPRECATION")
    fun state(): JSObject {
        val biometric = when {
            Build.VERSION.SDK_INT >= 30 ->
                host.getSystemService(BiometricManager::class.java)
                    .canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS
            Build.VERSION.SDK_INT == 29 ->
                host.getSystemService(BiometricManager::class.java).canAuthenticate() == BiometricManager.BIOMETRIC_SUCCESS
            else -> false
        }
        return JSObject().put("delay", delay).put("biometric", biometric)
            .put("elapsedMs", SystemClock.elapsedRealtime()).put("verified", verified && readable)
            .put("build", BuildConfig.VERSION_CODE.toString())
            .put("available", keyguard.isDeviceSecure).put("locked", locked)
            .put("active", active).put("generation", generation).put("checkSession", checkSession)
    }

    @Suppress("DEPRECATION")
    fun authenticate(call: PluginCall, fallback: (android.content.Intent) -> Unit) {
        val update = call.getInt("delay")
        if (!active || challenge != null || (update != null && (locked || update !in setOf(-1, 0, 60, 300)))) {
            return call.reject("Unlock this phone before changing app lock.")
        }
        if (!keyguard.isDeviceSecure) return call.reject("Set up a device lock to use app lock.")
        challenge = call
        try {
            if (Build.VERSION.SDK_INT < 29) {
                val prompt = keyguard.createConfirmDeviceCredentialIntent("HerSpace", "Verify it’s you")
                return fallback(checkNotNull(prompt))
            }
            val builder = BiometricPrompt.Builder(host).setTitle("Unlock HerSpace")
            if (Build.VERSION.SDK_INT >= 30) {
                builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    BiometricManager.Authenticators.DEVICE_CREDENTIAL)
            } else {
                builder.setDeviceCredentialAllowed(true)
            }
            val signal = CancellationSignal()
            cancellation = signal
            builder.build().authenticate(signal, host.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    finish(call, true)
                }
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    finish(call, false)
                }
            })
        } catch (_: Exception) {
            finish(call, false)
        }
    }

    fun finish(call: PluginCall?, success: Boolean) {
        if (call == null || call !== challenge) return
        challenge = null
        cancellation = null
        if (!success) return call.reject("Verification cancelled.")
        call.getInt("delay")?.let {
            if (!options.edit().putInt("delay", it).commit()) return call.reject("App lock could not be changed.")
        }
        locked = false
        verified = true
        backgroundAt = null
        generation++
        call.resolve(state())
        changed()
    }

    fun cancel() {
        cancellation?.cancel()
        finish(challenge, false)
    }
}
