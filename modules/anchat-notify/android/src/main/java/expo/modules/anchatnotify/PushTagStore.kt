package expo.modules.anchatnotify

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONException
import org.json.JSONObject

/**
 * The phone's push tag table, sealed at rest.
 *
 * WHY IT EXISTS. Every push goes to one of the account's topics on this phone and its wake names
 * no account (a deposit, a ring, and the nine account wakes):
 * it carries a tag `t` the phone computed and registered on the account's mailbox row. The wake
 * dispatch maps `t` to the account through this table before its cross-account check. A tag the
 * table does not hold is the named fact `push.tag_unknown`, never "the active account".
 *
 * JS writes the whole table (`{"v":1,"tags":{<t>: <accountId>}}`, replaced each time); the
 * dispatch only reads it. Sealed like the notification directory: AES-256-GCM under a
 * non-exportable Keystore key with no user authentication (the dispatch runs while the phone is
 * locked), in the app's no-backup directory, `0x01 | iv(12) | ciphertext | tag(16)`, with
 * `anchat-push-tags-v1` bound in as additional authenticated data.
 *
 * NO FALLBACK. A table that cannot be opened throws [TagTableUnreadableException]; the dispatch
 * names it and acts on nothing. It is never read as "no tags".
 */
object PushTagStore {
  private const val KEYSTORE = "AndroidKeyStore"
  private const val KEY_ALIAS = "anchat_push_tags_v1"
  private const val DIR_NAME = "push-tags"
  private const val FILE_NAME = "table.bin"
  private const val FORMAT_VERSION: Byte = 1
  private const val TABLE_VERSION = 1
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val KEY_BITS = 256
  private const val IV_BYTES = 12
  private const val TAG_BITS = 128
  private val AAD = "anchat-push-tags-v1".toByteArray(Charsets.UTF_8)
  private val TAG = Regex("^[0-9a-f]{16}$")

  class TagTableUnreadableException(message: String, cause: Throwable? = null) :
    Exception(message, cause)

  /** Checks [json] is a tag table and replaces the stored one atomically. */
  fun write(ctx: Context, json: String) {
    parse(json)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
    cipher.updateAAD(AAD)
    val sealed = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
    val iv = cipher.iv
    check(iv.size == IV_BYTES) { "the Keystore chose an IV of ${iv.size} bytes" }
    val target = file(ctx)
    val temp = File(target.parentFile, target.name + ".tmp")
    temp.outputStream().use { it.write(byteArrayOf(FORMAT_VERSION) + iv + sealed) }
    if (!temp.renameTo(target)) throw IOException("could not replace the push tag table")
  }

  /**
   * The account [tag] names on this phone, or null when the table does not hold it (or none was
   * written). Throws [TagTableUnreadableException] when a table exists and does not open.
   */
  fun accountFor(ctx: Context, tag: String): String? {
    val target = file(ctx)
    if (!target.exists()) return null
    val bytes = try {
      target.readBytes()
    } catch (e: IOException) {
      throw TagTableUnreadableException("the file cannot be read", e)
    }
    if (bytes.size < 1 + IV_BYTES + TAG_BITS / 8 || bytes[0] != FORMAT_VERSION) {
      throw TagTableUnreadableException("unknown file format")
    }
    val plain = try {
      val key = key(create = false)
        ?: throw TagTableUnreadableException("the key is gone from the Keystore")
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 1, IV_BYTES))
      cipher.updateAAD(AAD)
      cipher.doFinal(bytes, 1 + IV_BYTES, bytes.size - 1 - IV_BYTES)
    } catch (e: GeneralSecurityException) {
      throw TagTableUnreadableException("the file does not open under its key", e)
    } catch (e: ProviderException) {
      throw TagTableUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    }
    return parse(String(plain, Charsets.UTF_8))[tag]
  }

  /** Deletes the key, THEN the file (what remains of a failed second step opens under no key). */
  fun erase(ctx: Context) {
    val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
    if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS)
    val target = file(ctx)
    if (target.exists() && !target.delete()) throw IOException("could not delete the push tag table")
  }

  /** `{"v":1,"tags":{<16 lowercase hex>: <account id>}}`, or [TagTableUnreadableException]. */
  private fun parse(json: String): Map<String, String> {
    try {
      val obj = JSONObject(json)
      if (obj.optInt("v", -1) != TABLE_VERSION) throw TagTableUnreadableException("not a version $TABLE_VERSION table")
      val tags = obj.getJSONObject("tags")
      val out = HashMap<String, String>()
      for (tag in tags.keys()) {
        val account = tags.getString(tag)
        if (!TAG.matches(tag) || account.isBlank()) {
          throw TagTableUnreadableException("an entry is not a tag and an account")
        }
        out[tag] = account
      }
      return out
    } catch (e: JSONException) {
      throw TagTableUnreadableException("the table is not JSON", e)
    }
  }

  // Its own directory: the notification directory's lists every `.bin` it holds as an account.
  private fun file(ctx: Context): File =
    File(File(ctx.noBackupFilesDir, DIR_NAME).also { it.mkdirs() }, FILE_NAME)

  private fun key(create: Boolean): SecretKey? {
    val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
    (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    if (!create) return null
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    generator.init(
      KeyGenParameterSpec.Builder(
        KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(KEY_BITS)
        .build(),
    )
    return generator.generateKey()
  }
}
