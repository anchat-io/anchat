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
 * The notification directory of the account signed in on this phone, sealed at rest.
 *
 * WHY IT EXISTS. A push now carries ids only; the device names the sender and
 * the conversation itself. The composer (the ntfy service) runs with no JS and
 * no database, so the names must be somewhere it can read without decrypting a
 * message: this file. It holds display names, which are personal data, so it is
 * never plaintext at rest: AES-256-GCM under a key that lives only in the
 * Android Keystore (non-exportable) and is destroyed with the file, so an erase
 * is cryptographic as well as a delete.
 *
 * ONE PLACE, NAMED FOR NO ACCOUNT. A phone holds at most one directory, the signed-in account's:
 * a sign-out erases its own, the launch sweep every other, and a wake for another account is
 * dropped. So the file and its key have fixed names (`account.bin`, the alias of [ACCOUNT_KEY]),
 * and the account is written INSIDE the seal, first, then a line feed, then the directory. A
 * reader asks for an account and gets nothing when the directory here is another account's.
 *
 * The key needs NO user authentication on purpose: the composer runs while the
 * phone is locked, the same posture as the device key that signs the session.
 *
 * FILE FORMAT (modules/anchat-notify/FORMAT.md): `0x02 | iv(12) | ciphertext | tag(16)`, the
 * constant [AAD] bound in as additional authenticated data.
 *
 * What an earlier build left (a file and a key named by the account) is read as it is until the
 * app next writes the directory, and removed then ([RetiredDirectoryLayout]).
 *
 * NO FALLBACK. A file that cannot be opened (key gone, bytes altered, the file or the Keystore failing) throws
 * [DirectoryUnreadableException] with the reason; the composer names that in
 * its log and shows its generic notification. It is not read as "empty".
 */
object NotificationDirectoryStore {
  private const val KEYSTORE = "AndroidKeyStore"
  internal const val KEY_ALIAS_PREFIX = "anchat_notify_directory_v1_"
  /** The directory's key name. A record's name never holds a dot, so none collides with it. */
  private const val ACCOUNT_KEY = ".account"
  internal const val DIR_NAME = "notify-directory"
  private const val ACCOUNT_FILE = "account.bin"
  private const val FORMAT_VERSION: Byte = 2
  private const val RECORD_FORMAT_VERSION: Byte = 1
  private const val AAD = "anchat-notify-directory-v2"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val KEY_BITS = 256
  internal const val IV_BYTES = 12
  internal const val TAG_BITS = 128
  internal val ACCOUNT_ID = Regex("^[A-Za-z0-9_-]{1,64}$")

  /**
   * A file or record that does not open. [permanent]: it never will (unknown format, its key gone,
   * bytes that fail the tag), as against a Keystore that failed this once.
   */
  class DirectoryUnreadableException(
    message: String,
    cause: Throwable? = null,
    val permanent: Boolean = false,
  ) : Exception(message, cause)

  /** Seals [json] as [accountId]'s directory: the one this phone holds, whoever held it before. */
  fun write(ctx: Context, accountId: String, json: String) {
    requireAccountId(accountId)
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, keyFor(aliasFor(ACCOUNT_KEY), create = true))
    cipher.updateAAD(AAD.toByteArray(Charsets.UTF_8))
    val sealed = cipher.doFinal("$accountId\n$json".toByteArray(Charsets.UTF_8))
    val iv = cipher.iv
    check(iv.size == IV_BYTES) { "the Keystore chose an IV of ${iv.size} bytes" }
    val target = accountFile(ctx)
    val temp = File(target.parentFile, target.name + ".tmp")
    temp.outputStream().use { it.write(byteArrayOf(FORMAT_VERSION) + iv + sealed) }
    if (!temp.renameTo(target)) throw IOException("could not replace the directory")
    // Only once the new file is in place: a write that failed above loses nothing.
    // MUTATION: before the new file — a failed write leaves the phone with no directory.
    RetiredDirectoryLayout.removeAfterWrite(ctx, accountId)
  }

  /**
   * [accountId]'s directory JSON, or null when the phone holds none or holds another account's.
   * Throws [DirectoryUnreadableException] when a file exists and does not open.
   */
  fun read(ctx: Context, accountId: String): String? {
    requireAccountId(accountId)
    if (!accountFile(ctx).exists()) return RetiredDirectoryLayout.read(ctx, accountId)
    val (owner, json) = open(ctx) ?: return null
    // MUTATION: the owner not compared — a wake for another account is named from this one's.
    return if (owner == accountId) json else null
  }

  /** The directory goes when it is [accountId]'s. Throws when that cannot be told. Idempotent. */
  fun erase(ctx: Context, accountId: String) {
    requireAccountId(accountId)
    RetiredDirectoryLayout.erase(ctx, accountId)
    if (ownerGoes(ctx) { it == accountId }) destroyAccountFile(ctx)
  }

  /** Everything here that is not [keepAccountId]'s goes; with null, everything. Throws when that cannot be told. */
  fun eraseExcept(ctx: Context, keepAccountId: String?) {
    keepAccountId?.let { requireAccountId(it) }
    RetiredDirectoryLayout.eraseExcept(ctx, keepAccountId)
    if (keepAccountId == null) {
      // Nothing to keep, so nothing to learn: the directory goes unopened (a Keystore that fails a
      // read once would otherwise keep it until another launch).
      // MUTATION: opened to learn its owner first — a failed read keeps the directory.
      destroyAccountFile(ctx)
    } else if (ownerGoes(ctx) { it != keepAccountId }) {
      destroyAccountFile(ctx)
    }
  }

  /** Whether the phone holds [accountId]'s directory. Throws when that cannot be told. */
  fun holds(ctx: Context, accountId: String): Boolean {
    requireAccountId(accountId)
    if (RetiredDirectoryLayout.accounts(ctx).contains(accountId)) return true
    return when (val owner = owner(ctx)) {
      is Owner.Account -> owner.id == accountId
      else -> false
    }
  }

  /** Whether nothing here belongs to another account than [accountId]. Throws when that cannot be told. */
  fun holdsOnly(ctx: Context, accountId: String): Boolean {
    requireAccountId(accountId)
    if (RetiredDirectoryLayout.accounts(ctx).any { it != accountId }) return false
    return when (val owner = owner(ctx)) {
      is Owner.Account -> owner.id == accountId
      else -> true
    }
  }

  /**
   * The told feed positions a build before the phone's sealed record left beside the directory,
   * each with its account (`FeedTold`, anchat-ntfy, adopts and removes them).
   */
  fun retiredFeedFiles(ctx: Context): List<Pair<String, File>> = RetiredDirectoryLayout.feedFiles(ctx)

  /** Whether any directory is on the phone. Uses no key. */
  fun any(ctx: Context): Boolean =
    accountFile(ctx).exists() || RetiredDirectoryLayout.accounts(ctx).isNotEmpty()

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
    cipher.init(Cipher.ENCRYPT_MODE, keyFor(aliasFor(name), create = true))
    cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
    val sealed = cipher.doFinal(plain)
    val iv = cipher.iv
    check(iv.size == IV_BYTES) { "the Keystore chose an IV of ${iv.size} bytes" }
    return byteArrayOf(RECORD_FORMAT_VERSION) + iv + sealed
  }

  /**
   * [sealRecord]'s bytes opened under the key named [name]. Throws [DirectoryUnreadableException]
   * with the reason when they do not open (key gone, bytes altered, the Keystore failing).
   */
  fun openRecord(name: String, bytes: ByteArray): ByteArray {
    requireAccountId(name)
    if (bytes.size < 1 + IV_BYTES + TAG_BITS / 8 || bytes[0] != RECORD_FORMAT_VERSION) {
      throw DirectoryUnreadableException("unknown record format (${bytes.size} bytes)", permanent = true)
    }
    try {
      val key = keyFor(aliasFor(name), create = false)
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
   * Erases every directory, and every Keystore alias of this store by prefix, so a key whose file
   * is already gone (an interrupted erase, a restored data directory) does not outlive it.
   */
  fun eraseAll(ctx: Context) {
    val store = keyStore()
    for (alias in store.aliases().toList()) {
      if (alias.startsWith(KEY_ALIAS_PREFIX)) store.deleteEntry(alias)
    }
    for (file in directory(ctx).listFiles() ?: emptyArray()) {
      if (file.isFile && !file.delete()) throw IOException("could not delete a directory file")
    }
  }

  /** Who the directory here belongs to, as far as it can be told without failing. */
  private sealed class Owner {
    object None : Owner()
    class Account(val id: String) : Owner()
    /** Its key is gone or its bytes are altered: it opens for nobody, ever. */
    object Nobody : Owner()
  }

  /** The owner of `account.bin`. A Keystore that fails this once is thrown. */
  private fun owner(ctx: Context): Owner {
    if (!accountFile(ctx).exists()) return Owner.None
    return try {
      open(ctx)?.let { Owner.Account(it.first) } ?: Owner.None
    } catch (e: DirectoryUnreadableException) {
      if (e.permanent) Owner.Nobody else throw e
    }
  }

  /** Whether `account.bin` goes: it does when its owner [goes], or when it opens for nobody. */
  private fun ownerGoes(ctx: Context, goes: (String) -> Boolean): Boolean =
    when (val owner = owner(ctx)) {
      is Owner.None -> false
      is Owner.Nobody -> true
      is Owner.Account -> goes(owner.id)
    }

  /**
   * Deletes the directory's Keystore key, THEN its file. Key first: if the second step fails,
   * what remains is a file no key opens (ciphertext), never a readable file whose key survived.
   */
  private fun destroyAccountFile(ctx: Context) {
    val store = keyStore()
    val alias = aliasFor(ACCOUNT_KEY)
    if (store.containsAlias(alias)) store.deleteEntry(alias)
    val file = accountFile(ctx)
    if (file.exists() && !file.delete()) throw IOException("could not delete the directory")
  }

  /** `account.bin` opened: its owner and its JSON, or null when there is no file. */
  private fun open(ctx: Context): Pair<String, String>? {
    val file = accountFile(ctx)
    if (!file.exists()) return null
    val bytes = try {
      file.readBytes()
    } catch (e: IOException) {
      throw DirectoryUnreadableException("the file cannot be read", e)
    }
    if (bytes.size < 1 + IV_BYTES + TAG_BITS / 8 || bytes[0] != FORMAT_VERSION) {
      throw DirectoryUnreadableException("unknown file format (${bytes.size} bytes)", permanent = true)
    }
    val plain = openWith(aliasFor(ACCOUNT_KEY), AAD.toByteArray(Charsets.UTF_8), bytes)
    val text = String(plain, Charsets.UTF_8)
    val cut = text.indexOf('\n')
    val owner = if (cut > 0) text.substring(0, cut) else ""
    if (!ACCOUNT_ID.matches(owner)) {
      throw DirectoryUnreadableException("the sealed text names no account", permanent = true)
    }
    return owner to text.substring(cut + 1)
  }

  /** [bytes] (`version | iv | ciphertext | tag`) opened under the key [alias] with [aad]. */
  internal fun openWith(alias: String, aad: ByteArray, bytes: ByteArray): ByteArray {
    try {
      val key = keyFor(alias, create = false)
        ?: throw DirectoryUnreadableException("the directory's key is gone from the Keystore", permanent = true)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 1, IV_BYTES))
      cipher.updateAAD(aad)
      return cipher.doFinal(bytes, 1 + IV_BYTES, bytes.size - 1 - IV_BYTES)
    } catch (e: javax.crypto.AEADBadTagException) {
      throw DirectoryUnreadableException("the file does not open under its key", e, permanent = true)
    } catch (e: GeneralSecurityException) {
      throw DirectoryUnreadableException("the file does not open under its key", e)
    } catch (e: ProviderException) {
      // The Keystore daemon refusing or failing a call (a locked or restarting
      // keystore surfaces as this, not as a security exception).
      throw DirectoryUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    } catch (e: RuntimeException) {
      throw DirectoryUnreadableException("the Keystore failed: ${e.javaClass.simpleName}", e)
    }
  }

  internal fun requireAccountId(accountId: String) {
    require(ACCOUNT_ID.matches(accountId)) { "not an account id" }
  }

  // noBackupFilesDir: app-private and never in a cloud or device-to-device backup.
  internal fun directory(ctx: Context): File =
    File(ctx.noBackupFilesDir, DIR_NAME).also { it.mkdirs() }

  private fun accountFile(ctx: Context) = File(directory(ctx), ACCOUNT_FILE)

  internal fun aliasFor(name: String) = KEY_ALIAS_PREFIX + name

  internal fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun keyFor(alias: String, create: Boolean): SecretKey? {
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
