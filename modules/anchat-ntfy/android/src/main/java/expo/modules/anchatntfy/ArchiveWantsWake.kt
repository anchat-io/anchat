package expo.modules.anchatntfy

import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * The server's wake of a HOLDER account for a want (serverless/archive-want-push-handler): a device that joined the account, or a member, asks
 * for a public group's key this account holds. The envelope is `{"kind":"wake",
 * "type":"archive_wants","t"}` and nothing else: the device's tag, which [WakeDispatch] maps to
 * the account. It is NEVER shown as a notification.
 *
 *  - the app is in FRONT: its connection heard the want's live frame, and every connect reads
 *    the wants waiting (`archivekey.wants-pending`): nothing to start, said;
 *  - the app is NOT in front, whether its JavaScript is alive or not:
 *    [AnchatArchiveWantsTaskService] starts the headless task `AnchatArchiveWants`
 *    (runHeadlessArchiveWants), which reads the waiting wants and answers them, through the
 *    app's stack behind or one it builds and tears down. A JS listener behind is not enough:
 *    React Native stops JS timers there, and the socket with them ([PrekeysLowWake]).
 */
object ArchiveWantsWake {
  const val TAG = "AnchatArchiveWants"

  const val KIND = "wake"
  const val TYPE = "archive_wants"

  /** The task's name in AppRegistry (registerHeadlessTask, src/headless/registerHeadlessTasks.ts). */
  const val TASK_NAME = "AnchatArchiveWants"

  /** Android's ceiling on the task (60 s); the JS side spends 45 s of it (HEADLESS_WANTS_BUDGET_MS). */
  const val TASK_TIMEOUT_MS = 60_000L

  const val EXTRA_USER_ID = "anchat_archive_wants_user_id"

  /** The envelope when the body is a holder's want wake, else null. */
  fun parse(body: String): JSONObject? {
    if (!body.startsWith("{")) return null
    return try {
      val obj = JSONObject(body)
      if (obj.optString("kind") == KIND && obj.optString("type") == TYPE) obj else null
    } catch (_: Exception) {
      null
    }
  }

  /**
   * Act on a wake for [userId], the account its tag maps to on this phone. [activeUserId] is
   * the account signed in on this device: a wake for another account is not ours to answer.
   */
  fun handle(ctx: Context, userId: String, activeUserId: String?) {
    if (userId.isBlank()) {
      Log.w(TAG, "wake dropped: it names no account")
      return
    }
    if (!activeUserId.isNullOrBlank() && userId != activeUserId) {
      Log.i(TAG, "wake dropped: recipient=$userId != active=$activeUserId (cross-account)")
      return
    }
    if (AppVisibility.visible) {
      Log.i(TAG, "wake not tasked: the app is in front; its connection reads the waiting wants")
      return
    }
    val intent = Intent(ctx, AnchatArchiveWantsTaskService::class.java).putExtra(EXTRA_USER_ID, userId)
    try {
      ctx.startService(intent)
      Log.i(TAG, "wake: the app is not in front, headless task requested")
    } catch (e: Exception) {
      // Android refused to start it (background-start limits). The wants are then read at the
      // next connect — said, not swallowed.
      Log.e(TAG, "wake: headless task could not be started: ${e.message}")
    }
  }
}
