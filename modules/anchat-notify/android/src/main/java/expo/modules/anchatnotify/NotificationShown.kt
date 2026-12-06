package expo.modules.anchatnotify

import android.content.Context
import android.util.Log

/**
 * "Show in notifications" (AnChat, forensic finding F7): what a notification
 * shows of who wrote and where, ONE setting for the phone, read by the composers natively before any
 * JavaScript runs ([expo.modules.anchatntfy.WakeComposer], the ring's
 * [expo.modules.anchatntfy.CallNotifications]), as the keyboard setting is (anchat-private-keyboard).
 *
 *  - [NAME] (the DEFAULT, the behaviour before the setting): the sender's or the group's name in the
 *    title; never a message's text.
 *  - [NOTHING]: the title is the app's name and the text the type's generic line ("New message"):
 *    no name, no group, no avatar, for every type, the ring and the filling alert included. The
 *    OS keeps what a notification showed (its history, a lock screen, a watch): this is what it
 *    keeps.
 *
 * Stored in this module's own SharedPreferences file, apart from every account's data: it is the
 * phone's, not an account's, and an erase of an account leaves it.
 */
object NotificationShown {
  const val NAME = "name"
  const val NOTHING = "nothing"

  private const val PREFS = "anchat_notify_shown"
  private const val KEY = "shown"

  private const val TAG = "AnchatNotifyShown"

  /**
   * What a stored value means: [NAME] when none was ever stored ([raw] null), the value itself when
   * it is [NAME] or [NOTHING], and [NOTHING] for any other (a value this build does not know, from a
   * newer build or a damaged file), with [Parsed.unknown] naming it. The private side: an unknown
   * value never shows a name. The ONE reading of the stored value on Android; the iPhone's is
   * `NotificationShown.parse` (NotificationDirectoryStore.swift), JavaScript's
   * `parseNotificationShown` (anchat-notify/src/index.ts), held alike by notification-shown.test.ts.
   */
  fun parse(raw: String?): Parsed = when (raw) {
    null, NAME -> Parsed(NAME, null)
    NOTHING -> Parsed(NOTHING, null)
    else -> Parsed(NOTHING, raw)
  }

  data class Parsed(val value: String, val unknown: String?)

  /** The stored value, as it was stored (null when none was): JavaScript parses it itself. */
  fun stored(ctx: Context): String? =
    ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)

  /** The setting, [parse]d; an unknown stored value is read as [NOTHING] and said by name. */
  fun read(ctx: Context): String {
    val parsed = parse(stored(ctx))
    if (parsed.unknown != null) {
      Log.e(TAG, "notify.shown_unknown_value: a stored value this build does not know, read as nothing (${parsed.unknown.length} chars)")
    }
    return parsed.value
  }

  /** True when a notification may name who wrote and where. */
  fun namesShown(ctx: Context): Boolean = read(ctx) == NAME

  /** Stores the value, synchronously: the next composed notification reads it. */
  fun write(ctx: Context, value: String) {
    require(value == NAME || value == NOTHING) { "NotificationShown: '$value' is not name or nothing" }
    check(ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, value).commit()) {
      "NotificationShown: the value was not stored"
    }
  }
}
