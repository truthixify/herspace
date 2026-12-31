package xyz.herspace.app

import android.animation.ValueAnimator
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.SystemClock
import android.text.Spannable
import android.text.style.ForegroundColorSpan
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.LinearInterpolator
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.widget.Button
import android.widget.TextView
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.BridgeActivity
import com.getcapacitor.WebViewListener

class MainActivity : BridgeActivity() {
    private var fontScale = 1f
    private var opening: View? = null
    private var openingDots: ValueAnimator? = null
    private var keyboardVisible = false
    private val showRecoveryAt = SystemClock.uptimeMillis() + 2000L
    val showingOpening get() = opening != null
    var canvas: Int = 0
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(HerSpaceDevice::class.java)
        bridgeBuilder.addWebViewListener(object : WebViewListener() {
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (bridge?.webView !== view) return false
                showRecovery()
                return true
            }
        })
        super.onCreate(savedInstanceState)
        fontScale = resources.configuration.fontScale
        enableEdgeToEdge()
        if (android.os.Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val content = findViewById<View>(android.R.id.content)
        // Older WebViews can drop CSS safe areas after restoring a paired session.
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val occupied = WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            val edges = insets.getInsets(occupied)
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
            val showing = insets.isVisible(WindowInsetsCompat.Type.ime())
            if (keyboardVisible != showing) {
                keyboardVisible = showing
                bridge?.webView?.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('herspace-keyboard',{detail:$showing}))", null
                )
            }
            WindowInsetsCompat.Builder(insets).setInsets(occupied, Insets.NONE).build()
        }
        ViewCompat.requestApplyInsets(content)
        paintSurface(getColor(R.color.canvas))
        if (bridge == null) showRecovery() else showOpening()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val next = getColor(R.color.canvas)
        val appearanceChanged = canvas != next
        if (appearanceChanged) paintSurface(next)
        if (!appearanceChanged && fontScale == newConfig.fontScale) return
        fontScale = newConfig.fontScale
        val web = bridge?.webView
        if (web != null) {
            // Older WebViews take the user’s zoom percentage only when the view is created.
            val zoom = (fontScale * 100).toInt()
            if (zoom > 0 && web.settings.textZoom != zoom) web.settings.textZoom = zoom
            if (showingOpening) showOpening()
        } else {
            showRecovery()
        }
    }

    override fun onDestroy() {
        finishOpening()
        super.onDestroy()
    }

    private fun showOpening() {
        val container = findViewById<ViewGroup>(android.R.id.content)
        val surface = layoutInflater.inflate(R.layout.opening_screen, container, false)
        bridge.webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        finishOpening()
        opening = surface
        container.addView(surface)
        bindRetry(surface)
        surface.postDelayed({
            if (surface === opening) {
                surface.findViewById<View>(R.id.opening_mark).visibility = View.GONE
                surface.findViewById<View>(R.id.opening_recovery).visibility = View.VISIBLE
                animateDots(surface.findViewById(R.id.opening_label))
            }
        }, (showRecoveryAt - SystemClock.uptimeMillis()).coerceAtLeast(0))
    }

    private fun animateDots(label: TextView) {
        if (!ValueAnimator.areAnimatorsEnabled()) return
        val title = label.text.toString()
        label.contentDescription = title
        label.setText(title.removeSuffix("…") + "...", TextView.BufferType.SPANNABLE)
        val text = label.text as Spannable
        val hidden = ForegroundColorSpan(Color.TRANSPARENT)
        val dots = ValueAnimator.ofInt(1, 4).apply {
            duration = 1200
            repeatCount = ValueAnimator.INFINITE
            interpolator = LinearInterpolator()
            var last = 0
            addUpdateListener {
                val visible = (it.animatedValue as Int).coerceAtMost(3)
                if (last == visible) return@addUpdateListener
                last = visible
                text.removeSpan(hidden)
                if (visible < 3) {
                    text.setSpan(hidden, text.length - 3 + visible, text.length, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
            }
        }
        openingDots = dots
        dots.start()
    }

    fun finishOpening() {
        val surface = opening ?: return
        openingDots?.cancel()
        openingDots = null
        opening = null
        (surface.parent as? ViewGroup)?.removeView(surface)
    }

    private fun showRecovery() {
        finishOpening()
        val failed = bridge
        bridge = null
        setContentView(R.layout.native_help)
        // Capacitor releases plug-ins and destroys its WebView after detachment.
        failed?.onDestroy()
        ViewCompat.setAccessibilityHeading(findViewById(R.id.opening_issue), true)
        bindRetry(findViewById(android.R.id.content))
    }

    private fun bindRetry(surface: View) {
        surface.findViewById<Button>(R.id.retry_open).setOnClickListener {
            it.isEnabled = false
            recreate()
        }
    }

    fun paintSurface(color: Int) {
        canvas = color
        window.setBackgroundDrawable(ColorDrawable(color))
        findViewById<View>(android.R.id.content).setBackgroundColor(color)
        bridge?.webView?.setBackgroundColor(color)
    }
}
