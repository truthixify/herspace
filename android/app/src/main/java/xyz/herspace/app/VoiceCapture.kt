package xyz.herspace.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Base64
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.sqrt

internal class VoiceCapture(
    private val context: Context,
    private val permitted: () -> Boolean,
    private val update: (JSObject) -> Unit,
    private val interrupted: () -> Unit
) {
    companion object {
        private const val RATE = 16_000
        private const val SECONDS = 120
        private const val PART = 96 * 1024
        private const val INVALID = "Recording unavailable. Please try again."
        private const val CHANNEL = AudioFormat.CHANNEL_IN_MONO
        private const val FORMAT = AudioFormat.ENCODING_PCM_16BIT
        fun supported() = AudioRecord.getMinBufferSize(RATE, CHANNEL, FORMAT) > 0
    }

    private val main = Handler(Looper.getMainLooper())
    private var current: Take? = null
    val busy get() = current != null

    private inner class Take(val id: String, val input: AudioRecord) {
        val bytes = ByteArray(2 * RATE * SECONDS)
        val pcm = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        @Volatile var recording = true
        var limited = false
        var next = 0
        var stopListening: (() -> Unit)? = null
        val deadline = Runnable { if (current === this) limit(this) }
        val expire = Runnable { if (current === this) interrupted() }

        fun stop() {
            main.removeCallbacks(deadline)
            if (!recording) return
            synchronized(this) { recording = false }
            runCatching { stopListening?.invoke() }
            stopListening = null
            runCatching { input.stop() }
        }

        fun finish() {
            stop()
            main.removeCallbacks(expire)
            synchronized(this) { bytes.fill(0) }
        }

        fun capture() {
            val samples = ShortArray(RATE / 50)
            try {
                Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
                var last = SystemClock.elapsedRealtime()
                var peak = 0
                while (recording) {
                    val n = input.read(samples, 0, samples.size, AudioRecord.READ_BLOCKING)
                    if (!recording) break
                    if (n <= 0) error(INVALID)
                    val full = synchronized(this) {
                        if (recording) pcm.put(samples, 0, min(n, pcm.remaining()))
                        !pcm.hasRemaining()
                    }
                    if (full) {
                        main.post { if (current === this && recording) limit(this) }
                        break
                    }
                    for (i in 0 until n) peak = maxOf(peak, abs(samples[i].toInt()))
                    val now = SystemClock.elapsedRealtime()
                    if (now - last >= 80) {
                        val level = sqrt(peak / 32768.0)
                        main.post {
                            if (current === this && recording) {
                                if (!permitted()) interrupted()
                                else update(JSObject().put("id", id).put("level", level))
                            }
                        }
                        last = now
                        peak = 0
                    }
                }
            } catch (_: Exception) {
                main.post { if (current === this && recording) interrupted() }
            } finally {
                samples.fill(0)
                main.post {
                    if (recording) {
                        if (current === this) interrupted() else stop()
                    }
                    input.release()
                }
            }
        }
    }

    private fun limit(take: Take) {
        if (!take.recording) return
        take.stop()
        take.limited = true
        main.postDelayed(take.expire, 8000)
        update(JSObject().put("id", take.id).put("limit", true))
    }

    fun start(call: PluginCall) {
        var audio: AudioRecord? = null
        try {
            check(current == null && permitted())
            check(ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
            val id = requireNotNull(call.getString("id"))
            require(Regex("[a-f0-9-]{36}").matches(id))
            val size = AudioRecord.getMinBufferSize(RATE, CHANNEL, FORMAT)
            require(size > 0)
            audio = AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                .setAudioFormat(AudioFormat.Builder().setSampleRate(RATE).setChannelMask(CHANNEL).setEncoding(FORMAT).build())
                .setBufferSizeInBytes(maxOf(size * 2, RATE / 2))
                .build()
            check(audio.state == AudioRecord.STATE_INITIALIZED)
            val take = Take(id, audio)
            current = take
            if (Build.VERSION.SDK_INT >= 29) {
                val callback = object : AudioManager.AudioRecordingCallback() {
                    override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                        if (current === take && take.recording && configs.any {
                                it.clientAudioSessionId == take.input.audioSessionId && it.isClientSilenced
                            }) interrupted()
                    }
                }
                audio.registerAudioRecordingCallback(context.mainExecutor, callback)
                take.stopListening = { take.input.unregisterAudioRecordingCallback(callback) }
            }
            audio.startRecording()
            check(audio.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            if (Build.VERSION.SDK_INT >= 29) check(audio.activeRecordingConfiguration?.isClientSilenced != true)
            main.postDelayed(take.deadline, SECONDS * 1000L)
            Thread(take::capture, "HerSpace microphone").start()
            call.resolve()
        } catch (_: Exception) {
            if (audio != null && current?.input === audio) clear()
            audio?.release()
            call.reject(INVALID)
        }
    }

    fun end(call: PluginCall) {
        val take = current
        if (take == null || take.id != call.getString("id")) return call.reject(INVALID)
        take.stop()
        if (!permitted() || take.pcm.position() == 0 || take.next != 0) {
            clear()
            return call.reject(INVALID)
        }
        main.removeCallbacks(take.expire)
        main.postDelayed(take.expire, 8000)
        call.resolve(JSObject().put("rate", RATE).put("frames", take.pcm.position()).put("limit", take.limited))
    }

    fun read(call: PluginCall) {
        val take = current
        if (take == null || take.id != call.getString("id")) return call.reject(INVALID)
        val count = min(PART, 2 * take.pcm.position() - take.next)
        if (take.recording || !permitted() || call.getInt("offset") != take.next || count <= 0) {
            clear()
            return call.reject(INVALID)
        }
        val part = Base64.encodeToString(take.bytes, take.next, count, Base64.NO_WRAP)
        take.bytes.fill(0, take.next, take.next + count)
        take.next += count
        if (take.next == 2 * take.pcm.position()) clear()
        call.resolve(JSObject().put("data", part))
    }

    fun clear(id: String? = null) {
        val take = current ?: return
        if (id != null && id != take.id) return
        current = null
        take.finish()
    }
}
