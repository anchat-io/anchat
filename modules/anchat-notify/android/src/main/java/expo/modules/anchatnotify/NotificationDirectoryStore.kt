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

/**
 * The notification directory of an account, sealed at rest.
 *
 * WHY IT EXISTS. A push now carries ids only; the device names the sender and
 * the conversation itself. The composer (the ntfy service) runs with no JS and
 * no database, so the names must be somewhere it can read without decrypting a
 * message: this file. It holds display names, which are personal data, so it is
 * never plaintext at rest: AES-256-GCM under a key that lives only in the
 * Android Keystore (non-exportable, one per account) and is destroyed with the
 * file, so an erase is cryptographic as well as a delete.
 *
 * The key needs NO user authentication on purpose: the composer runs while the
 * phone is locked, the same posture as the device key that signs the session.
 *
 * FILE FORMAT (modules/anchat-notify/FORMAT.md): `0x01 | iv(12) | ciphertext | tag(16)`,
 * the account id bound in as additional authenticated data, so a file moved
 * under another account's name does not open.
 *
 * NO FALLBACK. A file that cannot be opened (key gone, bytes altered, the file or the Keystore failing) throws
 * [DirectoryUnreadableException] with the reason; the composer names that in
 * its log and shows its generic notification. It is not read as "empty".
 */
object NotificationDirectoryStore {
  private const val KEYSTORE = "AndroidKeyStore"
  private const val KEY_ALIAS_PREFIX = "anchat_notify_directory_v1_"
  private const val DIR_NAME = "notify-directory"
  private const val FILE_SUFFIX = ".bin"
  private const val FEED_SUFFIX = ".feed"
  private const val FORMAT_VERSION: Byte = 1
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val KEY_BITS = 256
  private const val IV_BYTES = 12
  private const val TAG_BITS = 128
  private val ACCOUNT_ID = Regex("^[A-Za-z0-9_-]{1,64}$")

  /**
   * A file or record that does not open. [permanent]: it never will (unknown format, its key gone,
   * bytes that fail the tag), as against a Keystore that failed this once.
   */
  class DirectoryUnreadableException(
    message: String,
    cause: Throwable? = null,
    val permanent: Boolean = false,
  ) : Exception(message, cause)

  /** Seals [json] for [accountId] and replaces the account's file atomically. */
  fun write(ctx: Context, accountId: String, json: String) {
    requireAccountId(accountId)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, keyFor(accountId, create = true))
    cipher.updateAAD(accountId.toByteArray(Charsets.UTF_8))
    val sealed = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
    val iv = cipher.iv
    check(iv.size == IV_BYTES) { "the Keystore chose an IV of ${iv.size} bytes" }
    val target = fileFor(ctx, accountId)
    val temp = File(target.parentFile, target.name + ".tmp")
    temp.outputStream().use { it.write(byteArrayOf(FORMAT_VERSION) + iv + sealed) }
    if (!temp.renameTo(target)) throw IOException("could not replace ${target.name}")
  }

  /**
   * The account's directory JSON, or null when none was ever written (or it was
   * erased). Throws [DirectoryUnreadableException] when a file exists and does not open.
   */
  fun read(ctx: Context, accountId: String): String? {
    requireAccountId(accountId)
    val file = fileFor(ctx, accountId)
    if (!file.exists()) return null
    val bytes = try {
      file.readBytes()
    } catch (e: IOException) {
      throw DirectoryUnreadableException("the file cannot be read", e)
    }
    if (bytes.size < 1 + IV_BYTES + TAG_BITS / 8 || bytes[0] != FORMAT_VERSION) {
      throw DirectoryUnreadableException("unknown file format (${bytes.size} bytes)")
    }
    try {
      val key = keyFor(accountId, create = false)
        ?: throw DirectoryUnreadableException("the account's key is gone from the Keystore")
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 1, IV_BYTES))
      cipher.updateAAD(accountId.toByteArray(Charsets.UTF_8))
      val plain = cipher.doFinal(bytes, 1 + IV_BYTES, bytes.size - 1 - IV_BYTES)
      return String(plain, Charsets.UTF_8)
    } catch (e: GeneralSecurityException) {
      throw DirectoryUnreadableException("the file does not open under the account's key", e)
    } catch (e: ProviderException) {
      // The Keystore daemon refusing or failing a call (a locked or restarting
      // keystore surfaces as this, not as a security exception).
      throw DirectoryUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    } catch (e: RuntimeException) {
      throw DirectoryUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    }
  }

  /**
   * The same seal, for another small record of this phone that must not be plaintext at rest
   * (the notification's call declines, `CallDeclineLedger`): [plain] sealed under this store's
   * Keystore key named [name] (its own alias, of this store's prefix, so [eraseAll] destroys it
   * with every directory), [name] bound in as additional authenticated data. Same format as a
   * directory file. Throws when the Keystore fails: the caller keeps nothing in the clear.
   */
  fun sealRecord(name: String, plain: ByteArray): ByteArray {
    requireAccountId(name)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, keyFor(name, create = true))
    cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
    val sealed = cipher.doFinal(plain)
    val iv = cipher.iv
    check(iv.size == IV_BYTES) { "the Keystore chose an IV of ${iv.size} bytes" }
    return byteArrayOf(FORMAT_VERSION) + iv + sealed
  }

  /**
   * [sealRecord]'s bytes opened under the key named [name]. Throws [DirectoryUnreadableException]
   * with the reason when they do not open (key gone, bytes altered, the Keystore failing).
   */
  fun openRecord(name: String, bytes: ByteArray): ByteArray {
    requireAccountId(name)
    if (bytes.size < 1 + IV_BYTES + TAG_BITS / 8 || bytes[0] != FORMAT_VERSION) {
      throw DirectoryUnreadableException("unknown record format (${bytes.size} bytes)", permanent = true)
    }
    try {
      val key = keyFor(name, create = false)
        ?: throw DirectoryUnreadableException("the record's key is gone from the Keystore", permanent = true)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 1, IV_BYTES))
      cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
      return cipher.doFinal(bytes, 1 + IV_BYTES, bytes.size - 1 - IV_BYTES)
    } catch (e: javax.crypto.AEADBadTagException) {
      throw DirectoryUnreadableException("the record does not open under its key", e, permanent = true)
    } catch (e: GeneralSecurityException) {
      throw DirectoryUnreadableException("the record does not open under its key", e)
    } catch (e: ProviderException) {
      throw DirectoryUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    } catch (e: RuntimeException) {
      throw DirectoryUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    }
  }

  /** Deletes the Keystore key of [sealRecord]'s [name]: whatever it sealed opens no more. Idempotent. */
  fun eraseRecordKey(name: String) {
    requireAccountId(name)
    val store = keyStore()
    val alias = aliasFor(name)
    if (store.containsAlias(alias)) store.deleteEntry(alias)
  }

  /**
   * Deletes the account's Keystore key, THEN its file. Key first: if the second
   * step fails, what remains is a file no key opens (ciphertext), never a readable
   * file whose key survived. Idempotent.
   */
  fun erase(ctx: Context, accountId: String) {
    requireAccountId(accountId)
    val store = keyStore()
    val alias = aliasFor(accountId)
    if (store.containsAlias(alias)) store.deleteEntry(alias)
    val file = fileFor(ctx, accountId)
    if (file.exists() && !file.delete()) throw IOException("could not delete ${file.name}")
    val feed = feedFileFor(ctx, accountId)
    if (feed.exists() && !feed.delete()) throw IOException("could not delete ${feed.name}")
  }

  /**
   * The newest position of the account's own feed (`user/<id>/feed`) this phone has told a
   * notification of, or null when none was ever recorded (the
   * Android position task catches the feed up from here to a wake's position, since an FCM
   * collapse key hands a sleeping phone one `message.new` of many). A number, not a name: kept
   * beside the account's directory, erased with it ([erase], [eraseAll], the launch sweep reads
   * [listAccounts]). A file that does not read as a position throws.
   */
  @Synchronized
  fun feedToldThrough(ctx: Context, accountId: String): Long? {
    requireAccountId(accountId)
    val file = feedFileFor(ctx, accountId)
    if (!file.exists()) return null
    val text = String(file.readBytes(), Charsets.UTF_8)
    return text.toLongOrNull()?.takeIf { it >= 1L }
      ?: throw IOException("the feed position file does not hold a position (${text.length} chars)")
  }

  /** Moves the account's told feed position forward to [seq], never back. Atomic. */
  @Synchronized
  fun advanceFeedToldThrough(ctx: Context, accountId: String, seq: Long) {
    requireAccountId(accountId)
    require(seq >= 1L) { "not a feed position" }
    val held = feedToldThrough(ctx, accountId)
    if (held != null && held >= seq) return
    val target = feedFileFor(ctx, accountId)
    val temp = File(target.parentFile, target.name + ".tmp")
    temp.outputStream().use { it.write(seq.toString().toByteArray(Charsets.UTF_8)) }
    if (!temp.renameTo(target)) throw IOException("could not replace ${target.name}")
  }

  /**
   * Erases every account's directory, and every Keystore alias of this store by
   * prefix, so a key whose file is already gone (an interrupted erase, a restored
   * data directory) does not outlive its account.
   */
  fun eraseAll(ctx: Context) {
    val store = keyStore()
    for (alias in store.aliases().toList()) {
      if (alias.startsWith(KEY_ALIAS_PREFIX)) store.deleteEntry(alias)
    }
    for (accountId in listAccounts(ctx)) erase(ctx, accountId)
  }

  /** The accounts that have a file, for the launch sweep of accounts no longer on the device. */
  fun listAccounts(ctx: Context): List<String> =
    (directory(ctx).listFiles { f -> f.name.endsWith(FILE_SUFFIX) || f.name.endsWith(FEED_SUFFIX) }
      ?.map { it.name.removeSuffix(FILE_SUFFIX).removeSuffix(FEED_SUFFIX) } ?: emptyList()).distinct()

  private fun requireAccountId(accountId: String) {
    require(ACCOUNT_ID.matches(accountId)) { "not an account id" }
  }

  // noBackupFilesDir: app-private and never in a cloud or device-to-device backup.
  private fun directory(ctx: Context): File =
    File(ctx.noBackupFilesDir, DIR_NAME).also { it.mkdirs() }

  private fun fileFor(ctx: Context, accountId: String) =
    File(directory(ctx), accountId + FILE_SUFFIX)

  private fun feedFileFor(ctx: Context, accountId: String) =
    File(directory(ctx), accountId + FEED_SUFFIX)

  private fun aliasFor(accountId: String) = KEY_ALIAS_PREFIX + accountId

  private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun keyFor(accountId: String, create: Boolean): SecretKey? {
    val alias = aliasFor(accountId)
    (keyStore().getKey(alias, null) as? SecretKey)?.let { return it }
    if (!create) return null
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    generator.init(
      KeyGenParameterSpec.Builder(
        alias,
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
