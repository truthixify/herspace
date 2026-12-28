package xyz.herspace.app

import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import android.view.View
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    var canvas: Int = 0
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(HerSpaceDevice::class.java)
        super.onCreate(savedInstanceState)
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
            WindowInsetsCompat.Builder(insets).setInsets(occupied, Insets.NONE).build()
        }
        ViewCompat.requestApplyInsets(content)
        paintSurface(getColor(R.color.canvas))
    }

    fun paintSurface(color: Int) {
        canvas = color
        window.setBackgroundDrawable(ColorDrawable(color))
        findViewById<View>(android.R.id.content).setBackgroundColor(color)
        bridge.webView.setBackgroundColor(color)
    }
}
