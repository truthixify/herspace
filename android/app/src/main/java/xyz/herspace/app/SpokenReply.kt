package xyz.herspace.app

import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.util.Base64
import kotlin.math.min

internal class ReplyBytes(val length: Int) : MediaDataSource() {
    private val data = ByteArray(length.also { require(it in 1..4 * 1024 * 1024) })
    private var received = 0
    private var closed = false

    @Synchronized fun append(offset: Int, encoded: String) {
        check(!closed && received == offset && encoded.length in 4..131072)
        val chunk = Base64.decode(encoded, Base64.NO_WRAP)
        try {
            require(chunk.isNotEmpty() && chunk.size <= length - received)
            chunk.copyInto(data, received)
            received += chunk.size
        } finally {
            chunk.fill(0)
        }
    }

    @Synchronized fun complete() = !closed && received == length
    override fun getSize() = length.toLong()

    @Synchronized override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (closed || received != length || position < 0 || position >= length) return -1
        if (size == 0) return 0
        if (size < 0 || offset < 0 || offset > buffer.size - size) return -1
        val start = position.toInt()
        val count = min(size, length - start)
        data.copyInto(buffer, offset, start, start + count)
        return count
    }

    @Synchronized override fun close() {
        if (!closed) data.fill(0)
        closed = true
    }
}

internal class SpokenReply(
    val id: String,
    size: Int,
    private val audio: AudioManager,
    private val allowed: () -> Boolean,
    private val progress: (Int) -> Unit,
    private val ended: (Boolean) -> Unit
) {
    private val data = ReplyBytes(size)
    private val main = Handler(Looper.getMainLooper())
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(attributes).setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener({ change ->
            if (change < 0) finish(true)
        }, main).build()
    private var focused = false
    private var player: MediaPlayer? = null
    private var closed = false
    private var ready: ((Boolean) -> Unit)? = null
    private val expired = Runnable { finish(false) }
    private val tick = object : Runnable {
        override fun run() {
            val active = player ?: return
            if (!allowed()) return finish(true)
            try {
                progress(active.currentPosition)
                main.postDelayed(this, 80)
            } catch (_: IllegalStateException) {
                finish(false)
            }
        }
    }

    private fun expireAfter(milliseconds: Long) {
        main.removeCallbacks(expired)
        main.postDelayed(expired, milliseconds)
    }

    fun append(size: Int, offset: Int, encoded: String) {
        check(!closed && allowed() && player == null && size == data.length)
        data.append(offset, encoded)
        expireAfter(8000)
    }

    fun play(started: (Boolean) -> Unit) {
        check(!closed && allowed() && player == null && data.complete())
        val next = MediaPlayer()
        player = next
        next.setAudioAttributes(attributes)
        next.setDataSource(data)
        next.setOnCompletionListener { finish(true) }
        next.setOnErrorListener { _, _, _ ->
            finish(false)
            true
        }
        next.setOnPreparedListener {
            if (closed) return@setOnPreparedListener
            try {
                check(allowed() && it.duration in 1..180000)
                focused = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                check(focused)
                it.start()
                expireAfter(it.duration + 3000L)
                ready?.invoke(true)
                ready = null
                main.post(tick)
            } catch (_: Exception) {
                finish(false)
            }
        }
        next.prepareAsync()
        ready = started
    }

    private fun finish(success: Boolean) {
        if (closed) return
        close()
        ended(success)
    }

    fun close() {
        if (closed) return
        closed = true
        main.removeCallbacks(expired)
        main.removeCallbacks(tick)
        player?.release()
        player = null
        if (focused) audio.abandonAudioFocusRequest(focus)
        data.close()
        ready?.invoke(false)
        ready = null
    }
}
