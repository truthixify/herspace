package xyz.herspace.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class ProtectedStore(context: Context, private val name: String) {
    private val alias = "xyz.herspace.app.$name"
    private val file = AtomicFile(File(context.noBackupFilesDir, name))

    private fun cannotConfirmAbsence(): Boolean {
        val base = file.baseFile
        val folder = base.parentFile ?: return true
        return !folder.canRead() || base.exists() ||
            File(base.path + ".bak").exists() || File(base.path + ".new").exists()
    }

    private fun key(create: Boolean): SecretKey {
        val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val current = keys.getKey(alias, null) as? SecretKey
        if (current != null) return current
        check(create)
        val spec = KeyGenParameterSpec.Builder(
            alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }.generateKey()
    }

    @Synchronized fun read(): String? {
        // AtomicFile may still have a recoverable pre-upgrade backup without a base file.
        val bytes = try {
            file.readFully()
        } catch (error: FileNotFoundException) {
            if (cannotConfirmAbsence()) throw error
            return null
        }
        require(bytes.size >= 29 && bytes[0].toInt() == 1)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, bytes, 1, 12))
        cipher.updateAAD(alias.toByteArray())
        return String(cipher.doFinal(bytes, 13, bytes.size - 13), Charsets.UTF_8)
    }

    @Synchronized fun write(value: String?) {
        if (value == null) {
            file.delete()
            check(!cannotConfirmAbsence())
            KeyStore.getInstance("AndroidKeyStore").apply {
                load(null)
                if (containsAlias(alias)) deleteEntry(alias)
            }
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        cipher.updateAAD(alias.toByteArray())
        check(cipher.iv.size == 12)
        val payload = byteArrayOf(1) + cipher.iv + cipher.doFinal(value.toByteArray())
        val stream = file.startWrite()
        try {
            stream.write(payload)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
        check(file.readFully().contentEquals(payload))
    }
}
