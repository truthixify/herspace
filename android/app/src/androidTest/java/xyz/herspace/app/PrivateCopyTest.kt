package xyz.herspace.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.DocumentsContract
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.result.contract.ActivityResultContracts
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class PrivateCopyTest {
    private val host = InstrumentationRegistry.getInstrumentation()
    private val resolver = host.targetContext.contentResolver
    private val stamp = UUID.randomUUID().toString()
    private val owner = CopyOwner(UUID.randomUUID(), UUID.randomUUID(), "https://isolated.invalid")
    private val inaccessible = Uri.parse("content://isolated.invalid/test")
    private fun hex(data: ByteArray) = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

    @Test fun requiresAnUnexpiredMatchingOwnerAndOneUserSelectedFile() {
        val grant = JSONObject().put("scope", owner.scope).put("deviceId", owner.device)
            .put("origin", owner.origin).put("token", "z".repeat(43))
            .put("expiresAt", Instant.now().plusSeconds(120).toString())
        val approved = setOf(owner.origin)
        assertEquals(owner, CopyOwner.current(grant.toString(), approved))
        assertTrue(runCatching { CopyOwner.current(grant.toString(), setOf("https://another.invalid")) }.isFailure)
        for (origin in listOf("", "http://isolated.invalid", "http://127.0.0.1:8097", "https://isolated.invalid/path")) {
            grant.put("origin", origin)
            assertTrue(runCatching { CopyOwner.current(grant.toString(), setOf(origin)) }.isFailure)
        }
        grant.put("origin", "http://127.0.0.1:8096")
        assertEquals(host.targetContext.packageName == "xyz.herspace.app.development",
            runCatching { CopyOwner.current(grant.toString(), emptySet()) }.isSuccess)
        grant.put("origin", owner.origin)
        grant.put("expiresAt", Instant.EPOCH.toString())
        assertTrue(runCatching { CopyOwner.current(grant.toString(), approved) }.isFailure)
        assertTrue(runCatching { CopyOwner.current(null, approved) }.isFailure)
        val choice = CopyChoice(owner, stamp, "pdf")
        assertFalse(choice.valid(owner))
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, choice.intent().action)
        assertEquals("Report.pdf", choice.intent().getStringExtra(Intent.EXTRA_TITLE))
        assertEquals("application/pdf", choice.intent().type)
        assertTrue(runCatching { choice.accept(Uri.parse("file:///private")) }.isFailure)
        choice.accept(inaccessible)
        assertTrue(choice.valid(owner))
        assertFalse(choice.valid(owner.copy(device = UUID.randomUUID())))
        assertFalse(choice.valid(owner.copy(scope = UUID.randomUUID())))
        assertTrue(runCatching { choice.open(owner, stamp, "pdf", 1, "0".repeat(64)) }.isFailure)
        assertTrue(runCatching { choice.open(owner, choice.id, "text", 1, "0".repeat(64)) }.isFailure)
        choice.open(owner, choice.id, "pdf", 1, "0".repeat(64)).use {
            assertFalse(choice.valid(owner))
            assertTrue(runCatching { it.append(1, "AQ==") }.isFailure)
            assertEquals(1, it.append(0, "AQ=="))
            assertTrue(runCatching { it.save(resolver) { true } }.isFailure)
        }
        assertTrue(runCatching { PrivateCopy(inaccessible, owner, 67108865, "0".repeat(64)) }.isFailure)
    }

    private fun chooseFile(intent: Intent, verify: (Uri) -> Unit) {
        check(Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish")
        val results = LinkedBlockingQueue<Uri>()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val picker = activity.activityResultRegistry.register("copy-" + stamp,
                    ActivityResultContracts.StartActivityForResult()) { result ->
                    result.data?.data?.let { results.offer(it) }
                }
                picker.launch(intent)
            }
            val until = SystemClock.elapsedRealtime() + 10000
            var clicked = false
            while (!clicked && SystemClock.elapsedRealtime() < until) {
                val root = host.uiAutomation.rootInActiveWindow
                if (root != null && root.packageName?.toString()?.endsWith(".documentsui") == true &&
                    root.findAccessibilityNodeInfosByText(stamp).isNotEmpty()) {
                    val save = root.findAccessibilityNodeInfosByText("Save")
                        .firstOrNull { it.isEnabled && it.isClickable && it.text?.toString()?.equals("Save", true) == true }
                    clicked = save?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
                }
                if (!clicked) SystemClock.sleep(75)
            }
            check(clicked) { "Files did not present this test document." }
            verify(checkNotNull(results.poll(5, TimeUnit.SECONDS)))
        }
    }

    @Test fun checksLargeBlocksAndReopensAnEmptyDocumentBeforeAndAfterWriting() {
        val choice = CopyChoice(owner, stamp, "history-json")
        val intent = choice.intent()
        assertEquals("application/json", intent.type)
        assertEquals("HerSpace.json", intent.getStringExtra(Intent.EXTRA_TITLE))
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, intent.action)
        assertTrue(intent.hasCategory(Intent.CATEGORY_OPENABLE))
        val data = JSONObject().put("value", "π".repeat(210000)).toString().toByteArray()
        val runPicker = InstrumentationRegistry.getArguments().getString("documentPicker") == "true"
        fun verify(uri: Uri) {
            try {
                choice.accept(uri)
                val encoded = Base64.encodeToString(data, Base64.NO_WRAP)
                fun fill(copy: PrivateCopy) {
                    assertTrue(runCatching { copy.append(0, encoded) }.isFailure)
                    var offset = 0
                    while (offset < data.size) {
                        val size = minOf(192 * 1024, data.size - offset)
                        val text = Base64.encodeToString(data, offset, size, Base64.NO_WRAP)
                        assertEquals(offset + size, copy.append(offset, text))
                        offset += size
                    }
                }
                PrivateCopy(uri, owner, data.size, hex(data)).use {
                    fill(it)
                    assertTrue(runCatching { it.save(resolver) { false } }.isFailure)
                }
                choice.open(owner, choice.id, choice.format, data.size, hex(data)).use {
                    fill(it)
                    if (runPicker) {
                        it.save(resolver) { true }
                        assertArrayEquals(data, checkNotNull(resolver.openInputStream(uri)).use { saved -> saved.readBytes() })
                    } else {
                        assertTrue(runCatching { it.save(resolver) { true } }.isFailure)
                    }
                }
                if (runPicker) {
                    PrivateCopy(uri, owner, 1, hex(byteArrayOf(1))).use {
                        it.append(0, "AQ==")
                        assertTrue(runCatching { it.save(resolver) { true } }.isFailure)
                    }
                    assertArrayEquals(data, checkNotNull(resolver.openInputStream(uri)).use { it.readBytes() })
                }
            } finally {
                if (runPicker) assertTrue(DocumentsContract.deleteDocument(resolver, uri))
            }
        }
        if (runPicker) chooseFile(intent.putExtra(Intent.EXTRA_TITLE, stamp + ".json"), ::verify)
        else verify(inaccessible)
    }
}
