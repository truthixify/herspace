package xyz.herspace.app

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.MemoryFile
import android.os.SystemClock
import android.util.Base64
import org.json.JSONObject
import java.io.Closeable
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

internal data class CopyOwner(val scope: UUID, val device: UUID, val origin: String) {
    companion object {
        fun current(value: String?, approved: Set<String>): CopyOwner {
            val grant = JSONObject(requireNotNull(value))
            val origin = grant.getString("origin")
            val local = BuildConfig.DEBUG && origin.isNotEmpty() && origin == BuildConfig.DEVELOPMENT_ORIGIN
            require(local || (origin in approved && Regex("https://[a-z0-9.-]+\\.[a-z]{2,}").matches(origin)))
            require(Regex("[a-zA-Z0-9_-]{43}").matches(grant.getString("token")))
            require(Instant.parse(grant.getString("expiresAt")).isAfter(Instant.now()))
            return CopyOwner(UUID.fromString(grant.getString("scope")), UUID.fromString(grant.getString("deviceId")), origin)
        }
    }
}

internal class CopyChoice(val owner: CopyOwner, val source: String, val format: String) {
    val id = UUID.randomUUID().toString()
    private val expires = SystemClock.elapsedRealtime() + 5 * 60_000
    private var destination: Uri? = null
    private val file = when (format) {
        "history-text" -> "text/plain" to "HerSpace.txt"
        "history-json" -> "application/json" to "HerSpace.json"
        "brief" -> "application/pdf" to "HerSpace.pdf"
        "pdf" -> "application/pdf" to "Report.pdf"
        "text" -> "text/plain" to "Report.txt"
        "markdown" -> "text/markdown" to "Report.md"
        else -> throw IllegalArgumentException()
    }

    init {
        require(source.matches(Regex("[a-zA-Z0-9_-]{1,128}")))
    }

    fun intent() = Intent(Intent.ACTION_CREATE_DOCUMENT)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(file.first)
        .putExtra(Intent.EXTRA_TITLE, file.second)

    fun accept(uri: Uri) {
        check(destination == null && uri.scheme == ContentResolver.SCHEME_CONTENT && !uri.authority.isNullOrBlank())
        destination = uri
    }

    fun valid(current: CopyOwner): Boolean = owner == current && destination != null &&
        SystemClock.elapsedRealtime() < expires

    fun open(current: CopyOwner, operation: String?, kind: String?, count: Int, expected: String): PrivateCopy {
        check(valid(current) && operation == id && kind == format)
        val uri = checkNotNull(destination)
        destination = null
        return PrivateCopy(uri, owner, count, expected)
    }
}

internal class PrivateCopy(
    private val uri: Uri,
    val owner: CopyOwner,
    private val expected: Int,
    private val sha256: String
) : Closeable {
    private val file: MemoryFile
    private val digest = MessageDigest.getInstance("SHA-256")
    private var received = 0
    private var finished = false

    init {
        require(expected in 1..64 * 1024 * 1024 && sha256.matches(Regex("[a-f0-9]{64}")))
        file = MemoryFile(null, expected)
    }

    fun append(offset: Int, data: String): Int {
        check(!finished && offset == received && data.length in 1..256 * 1024)
        val chunk = Base64.decode(data, Base64.NO_WRAP)
        try {
            require(chunk.size in 1..192 * 1024 && received + chunk.size <= expected)
            file.writeBytes(chunk, 0, offset, chunk.size)
            digest.update(chunk)
            received += chunk.size
            return received
        } finally {
            chunk.fill(0)
        }
    }

    private fun checksum() = digest.digest().joinToString("") { "%02x".format(it) }

    fun save(resolver: ContentResolver, current: () -> Boolean) {
        check(!finished && received == expected && checksum() == sha256 && current())
        finished = true
        val bytes = ByteArray(64 * 1024)
        try {
            // A previously edited picker target must never be overwritten.
            checkNotNull(resolver.openInputStream(uri)).use { check(it.read() == -1) }
            check(current())
            checkNotNull(resolver.openOutputStream(uri, "wt")).use { destination ->
                var position = 0
                while (position < expected) {
                    check(current())
                    val count = minOf(bytes.size, expected - position)
                    check(file.readBytes(bytes, position, 0, count) == count)
                    destination.write(bytes, 0, count)
                    position += count
                }
            }
            check(current())
            checkNotNull(resolver.openInputStream(uri)).use { saved ->
                var total = 0
                while (true) {
                    check(current())
                    val count = saved.read(bytes)
                    if (count == -1) break
                    require(count > 0 && total + count <= expected)
                    digest.update(bytes, 0, count)
                    total += count
                }
                check(total == expected && checksum() == sha256 && current())
            }
        } finally {
            bytes.fill(0)
        }
    }

    override fun close() {
        file.close()
        finished = true
    }
}
