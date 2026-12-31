package xyz.herspace.app

import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Test

class ReplyJourneyTest : InstalledJourney() {
    private fun js(expression: String): String {
        val answer = LinkedBlockingQueue<String>()
        test.runOnMainSync {
            requireNotNull(host.bridge).webView.evaluateJavascript(expression) { answer.offer(it) }
        }
        return answer.poll(2, TimeUnit.SECONDS) ?: error("Unavailable: installed reply bridge")
    }

    private fun awaitState(state: String) {
        val end = SystemClock.elapsedRealtime() + 8000
        var last: String
        do {
            ui.waitForIdle(80, 500)
            last = js("window.replyState")
            if (last == "\"$state\"") return
            if (last == "\"failed\"" || last == "\"unavailable\"") break
        } while (SystemClock.elapsedRealtime() < end)
        error("Unavailable: expected $state during reply, received $last")
    }

    @Test fun listenAndInterrupt() {
        val file = requireNotNull(InstrumentationRegistry.getArguments().getString("speech"))
        require(Regex("reply-[a-f0-9-]{36}\\.mp3").matches(file))
        val source = ui.executeShellCommand("cat /data/local/tmp/$file")
        val data = ParcelFileDescriptor.AutoCloseInputStream(source).use { it.readBytes() }
        require(data.size in 4097..100000)
        pair()
        tap("Homegirl")
        val script = """
            (async () => {
                window.replyState = 'preparing';
                const player = window.Capacitor.Plugins.HerSpaceDevice;
                const id = crypto.randomUUID();
                const updates = await player.addListener('speechUpdate', event => {
                    if (event.id !== id) return;
                    if (event.ended) {
                        window.replyState = event.failed ? 'failed' : 'ended';
                        updates.remove();
                    } else if (event.positionMs > 200) window.replyState = 'playing';
                });
                const sound = '${Base64.encodeToString(data, Base64.NO_WRAP)}';
                for (let i = 0; i < sound.length; i += 4096) {
                    await player.speechPart({id, data:sound.slice(i, i + 4096), offset:i * 3 / 4, size:${data.size}});
                }
                await player.playReply({id});
            })().catch(() => { window.replyState = 'unavailable'; });
        """.trimIndent()
        js(script)
        awaitState("playing")
        awaitState("ended")
        js(script)
        awaitState("playing")
        val manager = host.getSystemService(AudioManager::class.java)
        val other = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setOnAudioFocusChangeListener { }.build()
        try {
            val started = SystemClock.elapsedRealtime()
            check(manager.requestAudioFocus(other) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
            awaitState("ended")
            check(SystemClock.elapsedRealtime() - started < 1000) { "Unavailable: response to focus loss" }
        } finally {
            manager.abandonAudioFocusRequest(other)
        }
        js("""
            window.Capacitor.Plugins.HerSpaceDevice.addListener('interrupted', () => {
                window.replyState = 'interrupted';
            });
        """.trimIndent())
        js(script)
        awaitState("playing")
        leave()
        awaitState("interrupted")
        js(script)
        awaitState("unavailable")
        js("""
            window.Capacitor.Plugins.HerSpaceDevice.voiceReady({before:true}).then(result => {
                window.replyState = result.allowed ? 'failed' : 'disconnected';
            });
        """.trimIndent())
        awaitState("disconnected")
    }
}
