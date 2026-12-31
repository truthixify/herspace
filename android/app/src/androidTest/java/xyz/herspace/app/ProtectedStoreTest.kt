package xyz.herspace.app

import android.os.Bundle
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.security.KeyStore
import java.util.UUID
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtectedStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val name = "queue-check-" + UUID.randomUUID()
    private val store = ProtectedStore(context, name)
    private val file = File(context.noBackupFilesDir, name)

    @Test fun timesEncryptedWriteAndReopen() {
        val samples = (1..20).map {
            val id = "draft-latency-" + UUID.randomUUID()
            val draft = ProtectedStore(context, id)
            val payload = UUID.randomUUID().toString().repeat(112)
            try {
                assertNull(draft.read())
                val start = SystemClock.elapsedRealtimeNanos()
                draft.write(payload)
                val verified = ProtectedStore(context, id).read() == payload
                val elapsed = SystemClock.elapsedRealtimeNanos() - start
                assertTrue(verified)
                (elapsed + 999_999L) / 1_000_000L
            } finally {
                draft.write(null)
            }
        }
        val p95 = samples.sorted()[18]
        InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
            putString("stream", "HerSpace encrypted write and reopen ms=$samples p95=$p95 overBudget=${samples.count { it > 1000 }}\n")
        })
        assertTrue("Encrypted write and reopen p95=$p95 ms", p95 <= 1000)
    }

    @Test fun recoversInterruptedUpgradeThenErasesOnlyTheProtectedRecord() {
        val marker = UUID.randomUUID().toString()
        val backup = File(file.path + ".bak")
        val writing = File(file.path + ".new")
        try {
            assertNull(store.read())
            store.write(marker)
            assertFalse(file.readText().contains(marker))
            assertTrue(file.renameTo(backup))
            assertTrue(ProtectedStore(context, name).read() == marker)
            assertTrue(file.exists())
            assertFalse(backup.exists())
            writing.writeBytes(byteArrayOf(0))
            assertTrue(ProtectedStore(context, name).read() == marker)
            store.write(null)
            assertNull(store.read())
            assertFalse(file.exists() || backup.exists() || writing.exists())
            val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            assertFalse(keys.containsAlias("xyz.herspace.app.$name"))
        } finally {
            writing.delete()
            store.write(null)
        }
    }

    @Test fun preservesUnreadableCiphertext() {
        try {
            store.write(UUID.randomUUID().toString())
            val saved = file.readBytes()
            val damaged = saved.copyOf(saved.size - 1)
            file.writeBytes(damaged)
            assertTrue(runCatching { ProtectedStore(context, name).read() }.isFailure)
            assertTrue(file.readBytes().contentEquals(damaged))
            file.writeBytes(saved)
            assertTrue(ProtectedStore(context, name).read() != null)
        } finally {
            store.write(null)
        }
    }

    @Test fun retainsProtectedRecordAcrossAnInstalledUpdate() {
        val args = InstrumentationRegistry.getArguments()
        val identity = args.getString("storageTestId") ?: UUID.randomUUID().toString()
        val recordName = "upgrade-check-" + UUID.fromString(identity)
        val probe = ProtectedStore(context, recordName)
        val ciphertext = File(context.noBackupFilesDir, recordName)
        val pending = """
            {"version":1,"scope":"$identity","endpoint":"https://upgrade.invalid","items":[{"clientEventId":"$identity","occurredAt":"2026-04-01T02:00:00.000Z","timeZone":"UTC","episodeId":null,"origin":"android","payload":{"pain_level":0,"mood":null,"symptoms":[],"energy_level":null,"sleep_hours":null,"hydration_glasses":null,"currentOrRecentPregnancy":false,"free_text":"$identity","minimumLevel":"normal"}}]}
        """.trimIndent()
        val phase = args.getString("storageTestPhase")
        if (phase != "resume") {
            assertNull(probe.read())
            probe.write(pending)
            assertTrue(probe.read() == pending)
        }
        assertFalse(ciphertext.readText().contains(identity))
        if (phase == "capture") return
        if (phase != "resume") assertNull(phase)
        assertTrue(ProtectedStore(context, recordName).read() == pending)
        probe.write(null)
        assertNull(probe.read())
        assertFalse(ciphertext.exists())
    }
}
