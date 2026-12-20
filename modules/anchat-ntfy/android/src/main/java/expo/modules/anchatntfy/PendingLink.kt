package expo.modules.anchatntfy

import android.os.SystemClock

/**
 * The one link another app opened AnChat with, held until the JavaScript takes it
 * (`takePendingOpenedLink`). Filled only by [LinkReceiveActivity].
 *
 * IN PROCESS MEMORY ONLY, and on purpose: a phone seized after a logout or a duress
 * wipe must hold no trace that a group link or a friend code was opened on it, and a
 * process that dies forgets it. Never SharedPreferences, never the activity's intent:
 * MainActivity's intent never carries a link, so nothing can deliver it again. One
 * slot (a newer link replaces the one held); taken once; at most 30 minutes old.
 */
object PendingLink {
  private const val MAX_AGE_MS = 30L * 60L * 1000L

  private var url: String? = null
  private var offeredAt = 0L

  /** Non-null exactly while a JavaScript listener exists: told that a link is waiting. */
  @Volatile var listener: (() -> Unit)? = null

  @Synchronized
  fun offer(link: String) {
    url = link
    offeredAt = SystemClock.elapsedRealtime()
  }

  /** The link held, emptying the slot; null when none is held or it is too old. */
  @Synchronized
  fun take(): String? {
    val held = url ?: return null
    url = null
    return if (SystemClock.elapsedRealtime() - offeredAt <= MAX_AGE_MS) held else null
  }

  /** Tell the JavaScript, when it listens, that a link is waiting. */
  fun announce() {
    listener?.invoke()
  }
}
