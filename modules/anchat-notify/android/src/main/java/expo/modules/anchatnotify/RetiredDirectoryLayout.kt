package expo.modules.anchatnotify

import android.content.Context
import android.util.Log
import java.io.File
import java.io.IOException

/**
 * What a build before the fixed name left in the notification directory, read and removed, never
 * written: `<userId>.bin` (sealed under the Keystore alias of the same id, the id bound in as
 * additional data, first byte `0x01`) and `<userId>.feed` (the told feed position, a number).
 *
 * A push that arrives after the update, before the app is opened, is named from the old file
 * exactly as before. The app's next write of the directory removes the old files and their keys;
 * the told feed position of the account written stays until the phone's sealed record adopts it
 * (`FeedTold`, anchat-ntfy).
 */
internal object RetiredDirectoryLayout {
  private const val TAG = "AnchatNotifyDir"
  private const val FILE_SUFFIX = ".bin"
  private const val FEED_SUFFIX = ".feed"
  private const val FORMAT_VERSION: Byte = 1
  private const val CURRENT_NAME = "account"

  /** The accounts an old directory file is named by. */
  fun accounts(ctx: Context): List<String> = named(ctx, FILE_SUFFIX).map { it.first }

  /** The old told feed position files, by account: what the sealed record may adopt. */
  fun feedFiles(ctx: Context): List<Pair<String, File>> = named(ctx, FEED_SUFFIX)

  /**
   * [accountId]'s old directory, or null when it left none. Read only: nothing is written here, so
   * a wake after the update is named as before. Throws as the current file does.
   */
  fun read(ctx: Context, accountId: String): String? {
    val file = File(NotificationDirectoryStore.directory(ctx), accountId + FILE_SUFFIX)
    if (!file.exists()) return null
    val bytes = try {
      file.readBytes()
    } catch (e: IOException) {
      throw NotificationDirectoryStore.DirectoryUnreadableException("the file cannot be read", e)
    }
    val tagBytes = NotificationDirectoryStore.TAG_BITS / 8
    if (bytes.size < 1 + NotificationDirectoryStore.IV_BYTES + tagBytes || bytes[0] != FORMAT_VERSION) {
      throw NotificationDirectoryStore.DirectoryUnreadableException(
        "unknown file format (${bytes.size} bytes)",
        permanent = true,
      )
    }
    val plain = NotificationDirectoryStore.openWith(
      NotificationDirectoryStore.aliasFor(accountId),
      accountId.toByteArray(Charsets.UTF_8),
      bytes,
    )
    return String(plain, Charsets.UTF_8)
  }

  /**
   * After the current file is in place: every old directory file and its key go, and the old
   * told feed positions of other accounts. A removal that fails is said by name and tried again at
   * the next write; it never fails the write, whose file is already the truth.
   */
  fun removeAfterWrite(ctx: Context, writtenAccountId: String) {
    try {
      for ((id, file) in named(ctx, FILE_SUFFIX)) removeOld(id, file)
      for ((id, file) in named(ctx, FEED_SUFFIX)) {
        if (id != writtenAccountId) delete(file)
      }
    } catch (e: Exception) {
      Log.w(TAG, "directory.retired_layout_kept: ${e.javaClass.simpleName}")
    }
  }

  /** [accountId]'s old files and key go. Throws when they cannot. */
  fun erase(ctx: Context, accountId: String) {
    val dir = NotificationDirectoryStore.directory(ctx)
    removeOld(accountId, File(dir, accountId + FILE_SUFFIX))
    delete(File(dir, accountId + FEED_SUFFIX))
  }

  /** Every old file and key not [keepAccountId]'s goes; with null, all. Throws when they cannot. */
  fun eraseExcept(ctx: Context, keepAccountId: String?) {
    for ((id, file) in named(ctx, FILE_SUFFIX)) if (id != keepAccountId) removeOld(id, file)
    for ((id, file) in named(ctx, FEED_SUFFIX)) if (id != keepAccountId) delete(file)
  }

  /** The key first: what a failed delete leaves is a file no key opens. */
  private fun removeOld(accountId: String, file: File) {
    val store = NotificationDirectoryStore.keyStore()
    val alias = NotificationDirectoryStore.aliasFor(accountId)
    if (store.containsAlias(alias)) store.deleteEntry(alias)
    delete(file)
  }

  private fun delete(file: File) {
    if (file.exists() && !file.delete()) throw IOException("could not delete an earlier directory file")
  }

  /** The old files of [suffix], each with the account its name holds. */
  private fun named(ctx: Context, suffix: String): List<Pair<String, File>> =
    (NotificationDirectoryStore.directory(ctx).listFiles() ?: emptyArray())
      .filter { it.isFile && it.name.endsWith(suffix) }
      .map { it.name.removeSuffix(suffix) to it }
      .filter { (id, _) -> id != CURRENT_NAME && NotificationDirectoryStore.ACCOUNT_ID.matches(id) }
}
