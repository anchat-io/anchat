package expo.modules.anchatntfy

import android.content.Context
import expo.modules.anchatnotify.NotificationDirectoryStore
import java.io.File
import java.io.IOException

/**
 * The newest position of the signed-in account's own feed (`user/<id>/feed`) this phone told a
 * notification of: one sealed record of the phone ([PhoneRecords.FEED_TOLD]), never a plain file.
 * The headless position task catches the feed up from it to a wake's position, since an FCM
 * collapse key hands a sleeping phone one `message.new` of many.
 *
 * Text `{"v":1,"account":"<userId>","seq":N}`: the account is inside the seal, so the file names
 * nobody. Forward only; a record of another account is replaced by the next advance. Read from
 * memory after the one load per process [PhoneRecords.warm] starts; an advance changes memory and
 * seals before it returns (its caller is the module's thread, after the notifications are posted).
 *
 * A record that cannot be read now (the Keystore failing this once) is thrown, never read as
 * "none": an advance from "none" could move a stored position back and tell its messages again.
 */
internal object FeedTold {
  private val RECORD = Regex("""^\{"v":1,"account":"([A-Za-z0-9_-]{1,64})","seq":([1-9][0-9]{0,17})\}$""")
  private val ACCOUNT_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
  private val DIGITS = Regex("^[1-9][0-9]{0,17}$")

  fun record(accountId: String, seq: Long): String {
    require(ACCOUNT_ID.matches(accountId)) { "not an account id" }
    require(seq >= 1L) { "not a feed position" }
    return """{"v":1,"account":"$accountId","seq":$seq}"""
  }

  /** The record's account and position, or null when [text] is not a record. */
  fun parse(text: String?): Pair<String, Long>? {
    val m = RECORD.matchEntire(text ?: return null) ?: return null
    return m.groupValues[1] to m.groupValues[2].toLong()
  }

  /** The account a record names, or null. */
  fun accountOf(text: String?): String? = parse(text)?.first

  /** The position told for [accountId] in [text], or null when it holds none of that account's. */
  fun toldIn(text: String?, accountId: String): Long? =
    parse(text)?.takeIf { it.first == accountId }?.second

  /**
   * The record after [accountId] told through [seq]: null when it stays as it is (never back). A
   * record of another account, or one that is not a record, is replaced.
   */
  fun advancedIn(text: String?, accountId: String, seq: Long): String? {
    val held = toldIn(text, accountId)
    // MUTATION: no forward-only check — an older position moves the record back.
    if (held != null && held >= seq) return null
    return record(accountId, seq)
  }

  /**
   * What an earlier build left beside the directory, `<userId>.feed`, taken in when there is
   * exactly one (the signed-in account's: the directory's write removes the others). Its file is
   * removed once the record is sealed.
   */
  fun adopt(
    files: List<Pair<String, File>>,
    read: (File) -> String?,
    lastModified: (File) -> Long,
    delete: (File) -> Unit,
  ): Adopted? {
    val (accountId, file) = files.singleOrNull() ?: return null
    val digits = read(file)?.trim()
    if (digits == null || !DIGITS.matches(digits) || !ACCOUNT_ID.matches(accountId)) {
      // Not a position: nothing to carry, and nothing worth keeping in the clear.
      delete(file)
      return null
    }
    return Adopted(record(accountId, digits.toLong()), lastModified(file)) { sealed ->
      // MUTATION: removed before it is sealed — a failed seal loses the position.
      if (sealed) delete(file)
    }
  }

  /** The position told for [accountId], or null when none was. Throws when it cannot be read now. */
  fun toldThrough(ctx: Context, accountId: String): Long? {
    val slot = PhoneRecords.feedTold(ctx)
    synchronized(this) {
      val text = slot.get()
      if (!slot.loaded()) throw IOException("the told feed position cannot be read now")
      return toldIn(text, accountId)
    }
  }

  /** Moves [accountId]'s told position forward to [seq], never back. Throws when it cannot be read now. */
  fun advance(ctx: Context, accountId: String, seq: Long) {
    require(seq >= 1L) { "not a feed position" }
    val slot = PhoneRecords.feedTold(ctx)
    synchronized(this) {
      val text = slot.get()
      if (!slot.loaded()) throw IOException("the told feed position cannot be read now")
      advancedIn(text, accountId, seq)?.let { slot.set(it) }
    }
  }

  /** The old files the record adopts, as the directory's store lists them. */
  fun retiredFiles(ctx: Context): List<Pair<String, File>> =
    NotificationDirectoryStore.retiredFeedFiles(ctx)
}
