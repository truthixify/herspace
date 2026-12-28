package xyz.herspace.app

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
        val probe = ProtectedStore(context, "upgrade-check-" + UUID.fromString(identity))
        when (args.getString("storageTestPhase")) {
            "capture" -> {
                assertNull(probe.read())
                probe.write(identity)
                assertTrue(probe.read() == identity)
            }
            "resume" -> {
                assertTrue(probe.read() == identity)
                probe.write(null)
                assertNull(probe.read())
            }
            else -> {
                probe.write(identity)
                assertTrue(ProtectedStore(context, "upgrade-check-" + identity).read() == identity)
                probe.write(null)
                assertNull(probe.read())
            }
        }
    }
}
