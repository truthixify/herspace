package xyz.herspace.app

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.util.concurrent.Executors

internal class CopyPicker(
    private val resolver: ContentResolver,
    private val session: ProtectedStore,
    private val approved: Set<String>,
    private val readable: () -> Boolean
) {
    private val writer = Executors.newSingleThreadExecutor()
    @Volatile private var choice: CopyChoice? = null
    @Volatile private var active: String? = null
    private var staging: PrivateCopy? = null
    private var pending: CopyChoice? = null
    private var pendingCall: PluginCall? = null

    private fun owner() = CopyOwner.current(session.read(), approved)

    fun choose(call: PluginCall, launch: (Intent) -> Unit) {
        if (!readable() || pending != null || active != null) return call.reject("Unlock your phone and finish any current save.")
        try {
            val item = CopyChoice(owner(), requireNotNull(call.getString("source")), requireNotNull(call.getString("format")))
            choice = null
            pending = item
            pendingCall = call
            launch(item.intent())
        } catch (_: Exception) {
            pending = null
            pendingCall = null
            call.reject("Could not open Files.")
        }
    }

    fun result(call: PluginCall?, uri: Uri?) {
        val candidate = pending
        val request = pendingCall
        pending = null
        pendingCall = null
        if (candidate == null || request == null || call !== request) {
            request?.reject("Choose a file again.")
            if (call !== request) call?.reject("Choose a file again.")
            return
        }
        try {
            if (uri == null) return call.resolve(JSObject())
            candidate.accept(uri)
            check(candidate.valid(owner()))
            choice = candidate
            call.resolve(JSObject().put("id", candidate.id))
        } catch (_: Exception) {
            call.reject("Could not confirm that file.")
        }
    }

    fun selected(call: PluginCall) {
        try {
            val selected = choice
            val value = JSObject()
            if (readable() && selected != null && selected.source == call.getString("source") &&
                selected.format == call.getString("format") && selected.valid(owner()))
                value.put("id", selected.id)
            call.resolve(value)
        } catch (_: Exception) {
            call.reject("Check your session.")
        }
    }

    private fun clear() {
        staging?.close()
        staging = null
        active = null
    }

    private fun work(call: PluginCall, action: (String) -> Unit) {
        writer.execute {
            val id = call.getString("id")
            try {
                require(id != null && readable())
                action(id)
            } catch (_: Exception) {
                if (id == active) clear()
                call.reject("The copy could not be confirmed.")
            }
        }
    }

    fun begin(call: PluginCall) = work(call) { id ->
        check(active == null)
        val selected = checkNotNull(choice)
        check(selected.id == id)
        active = id
        choice = null
        staging = selected.open(owner(), id, call.getString("format"),
            requireNotNull(call.getInt("bytes")), requireNotNull(call.getString("sha256")))
        check(readable() && id == active)
        call.resolve()
    }

    fun append(call: PluginCall) = work(call) { id ->
        check(id == active)
        val received = checkNotNull(staging).append(requireNotNull(call.getInt("offset")), requireNotNull(call.getString("data")))
        call.resolve(JSObject().put("received", received))
    }

    fun finish(call: PluginCall) = work(call) { id ->
        check(id == active)
        val copy = checkNotNull(staging)
        check(copy.owner == owner())
        copy.save(resolver) { id == active && readable() }
        check(copy.owner == owner() && id == active && readable())
        clear()
        call.resolve(JSObject().put("saved", true))
    }

    fun discard(call: PluginCall) {
        val id = call.getString("id")
        if (id != null && id == choice?.id) choice = null
        if (id != null && id == active) interrupt()
        call.resolve()
    }

    fun sessionChanged() {
        val current = runCatching { owner() }.getOrNull()
        if (choice?.owner != current) choice = null
        if (active != null) interrupt()
    }

    fun interrupt() {
        active = null
        if (!writer.isShutdown) writer.execute(::clear)
    }

    fun close() {
        pending = null
        pendingCall = null
        choice = null
        interrupt()
        writer.shutdown()
    }
}
