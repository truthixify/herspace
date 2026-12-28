package xyz.herspace.app

import android.graphics.Color
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "HerSpaceDevice")
class HerSpaceDevice : Plugin() {
    private val session by lazy { ProtectedStore(context, "session") }

    @PluginMethod
    fun open(call: PluginCall) {
        try {
            val result = JSObject().put("debug", BuildConfig.DEBUG)
                .put("origin", config.getString("origin", ""))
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
