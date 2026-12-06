package expo.modules.anchatntfy

import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * An account wake about an item. No wake names a conversation, a message or a Space: it carries `p`, the seq of the event
 * it is about on the account's OWN feed, which the server finds per recipient so the members of a
 * group are not told one shared value. Nothing can be composed from `p` natively: the app's
 * JavaScript reads its feed at the position (`wakePosition.ts`, with the account's session) and
 * hands the wake back with the ids ([AnchatNtfyModule] `postResolvedWake`), which [WakeComposer]
 * composes exactly as before (the directory's names, the mute, the tap route).
 *
 * Always through the headless task `AnchatWakePosition` ([AnchatWakePositionTaskService]), in
 * front or behind: the task runs on the app's live stack when there is one and builds one the way
 * a cold start does when there is not (as the deposit wake's does, [DepositWake]); a task is also
 * what keeps the JavaScript timers, and so the socket, running behind. A wake that could not be
 * read is posted by the task with the generic wording, said by name; a task Android refuses to
 * start is posted HERE with the same generic wording (`wake.position_task_not_started`).
 *
 * `badge.sync` comes here too: the read's chat is at the position, and the task hands it back so
 * the composer takes that chat's notifications down. A wake of these types with no position (the
 * server found none in the feed's window) never comes here: [WakeDispatch] hands it to the composer
 * as it is (the generic wording; a badge naming nothing dismisses nothing).
 */
object PositionWake {
  const val TAG = "AnchatPositionWake"

  /**
   * The wake types whose item is at a position. The security alert is one: the phone approving a QR link reads the device at its position and posts no
   * alert about the device it is linking. Composed natively before, JS was never asked and the
   * owner's own link raised the alert over the link screen. Owed until the task settles it
   * ([SecurityAlertOwed]): no failure on this route loses it. One with no position is composed
   * natively as before ([WakeDispatch]).
   */
  val TYPES = setOf(
    WakeComposer.TYPE_MESSAGE,
    WakeComposer.TYPE_MESSAGE_PINNED,
    WakeComposer.TYPE_GROUP_INVITATION,
    WakeComposer.TYPE_SPACE_STARTED,
    WakeComposer.TYPE_BADGE_SYNC,
    WakeComposer.TYPE_SECURITY_ALERT,
  )

  /** The wake's position key. */
  const val KEY_POSITION = "p"

  /** The task's name in AppRegistry (registerHeadlessTasks.ts). */
  const val TASK_NAME = "AnchatWakePosition"

  /** Android's headless budget; the JS side spends 45 s of it (HEADLESS_POSITION_BUDGET_MS). */
  const val TASK_TIMEOUT_MS = 60_000L

  const val EXTRA_USER_ID = "anchat_position_user_id"
  const val EXTRA_WAKE = "anchat_position_wake"

  /** The wake's position when its type has its item at one, else null. */
  fun positionOf(wake: JSONObject): Long? {
    if (wake.optString("type") !in TYPES) return null
    val p = wake.optLong(KEY_POSITION, 0L)
    return if (p >= 1L) p else null
  }

  /**
   * Hands the wake for [userId] (the account its tag maps to on this phone) to the task. [wake] is
   * the parsed envelope and [body] the wake as it came ([ntfyId] its push's id). [activeUserId] is
   * the account signed in: a wake for another account is not ours (the guard every wake has).
   * True when the task was started (the wake's timeline stays open for it).
   */
  fun handle(ctx: Context, userId: String, wake: JSONObject, body: String, ntfyId: String, activeUserId: String?): Boolean {
    if (!activeUserId.isNullOrBlank() && userId != activeUserId) {
      Log.i(TAG, "wake dropped: recipient=$userId != active=$activeUserId (cross-account)")
      return false
    }
    val intent = Intent(ctx, AnchatWakePositionTaskService::class.java)
      .putExtra(EXTRA_USER_ID, userId)
      .putExtra(EXTRA_WAKE, body)
    // A security alert is owed before the task can run: posted at the deadline unless the task
    // posts it or names it the own-link join.
    // MUTATION: not owed — a task that throws or times out leaves the alert untold.
    val alertAt = if (wake.optString("type") == WakeComposer.TYPE_SECURITY_ALERT) positionOf(wake) else null
    if (alertAt != null) SecurityAlertOwed.owe(ctx, userId, alertAt, wake, body, ntfyId)
    try {
      ctx.startService(intent)
      Log.i(TAG, "wake handed to the task (app visible=${AppVisibility.visible})")
      return true
    } catch (e: Exception) {
      // Android refused the start (background-start limits, a dead process's service): the item
      // cannot be read, so the wake is composed as it came, with the type's generic wording and
      // the setting's (the composer's own path for a wake with no ids), never dropped. A
      // `badge.sync` with no chat dismisses nothing, said by the composer.
      // MUTATION: logged and stopped — a public group's message on a phone in the background is
      // never told.
      Log.e(TAG, "wake.position_task_not_started: posting the generic wording (${e.javaClass.simpleName})")
      // A security alert is posted here, now, and owed no longer (its deadline would post it twice).
      if (alertAt != null) SecurityAlertOwed.settle(userId, alertAt)
      WakeComposer.handle(
        ctx, userId, wake, body, ntfyId, WakeDispatch.appName(ctx), activeUserId,
        WakeDispatch.nextNotificationId(),
      )
      return false
    }
  }
}
