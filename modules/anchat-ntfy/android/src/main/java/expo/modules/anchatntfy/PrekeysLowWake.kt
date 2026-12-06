package expo.modules.anchatntfy

import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * The server's wake for a low one-time prekey pool, on the Android (ntfy) leg
 * (serverless/prekey-low-push-handler). The body of the ntfy message is
 * an envelope `{"kind":"wake","type":"prekeys_low","t","deviceId"}`: the device's
 * tag, which [WakeDispatch] maps to the account (no wake names one);
 * it is NEVER shown as a notification, whatever happens to it here.
 *
 * Chosen by where the app is, never by whether its JavaScript is alive:
 *
 *  - the app is in FRONT and listening ([PrekeysLowBus]): the wake is an event,
 *    and the running account stack looks at its pool (CompositionRoot);
 *  - the app is in FRONT with no listener: its stack is being built or torn down
 *    and counts its pool on its own connect and foreground — said, not dropped
 *    silently;
 *  - the app is NOT in front, whether its JavaScript is alive or not:
 *    [AnchatPrekeysLowTaskService] starts the headless task `AnchatPrekeysLow`
 *    (runHeadlessPrekeyLook). With no app in the process it builds the account's
 *    stack, looks once and tears it down; beside a live stack it looks through
 *    that stack.
 *
 * Why a live listener is not enough behind (Pixel, on the
 * deposit wake — [DepositWake]): React Native stops JS timers while the host is
 * paused and no headless task runs. The socket's keepalive and reconnect are
 * timers, so a minute after the app went behind the socket was closed and stayed
 * closed; a wake handed to the listener asked for a look whose count had no
 * connection to be asked on, and the pool stayed low until the app was opened. A
 * headless task keeps the timers running for as long as it lasts.
 */
object PrekeysLowWake {
  const val TAG = "AnchatPrekeysLow"

  /** `kind` of the ntfy envelope, and the wake's `type` (PrekeysLowNtfyKind / PrekeysLowPushType). */
  const val KIND = "wake"
  const val TYPE = "prekeys_low"

  /** The task's name in AppRegistry (registerHeadlessTask, the app's entry file). */
  const val TASK_NAME = "AnchatPrekeysLow"

  /**
   * How long Android lets the task hold the process awake before it ends it
   * regardless: the guard that a JS task which hangs does not keep a wake lock for
   * hours. 60 s is the budget Android gives a headless task to finish, and the
   * JS side spends 45 s of it on the look (HEADLESS_LOOK_BUDGET_MS) so the stack's
   * 10 s shutdown still fits inside it.
   */
  const val TASK_TIMEOUT_MS = 60_000L

  const val EXTRA_USER_ID = "anchat_prekeys_low_user_id"
  const val EXTRA_DEVICE_ID = "anchat_prekeys_low_device_id"

  /** The envelope when the ntfy body is a low-pool wake, else null. */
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
   * Act on a wake for [userId], the account its tag maps to on this phone ([WakeDispatch]).
   * [activeUserId] is the account signed in on this device, for the cross-account guard
   * the message branch has: a wake for another account is not ours to answer.
   */
  fun handle(ctx: Context, userId: String, env: JSONObject, activeUserId: String?) {
    val deviceId = env.optString("deviceId")
    if (userId.isBlank() || deviceId.isBlank()) {
      Log.w(TAG, "wake dropped: it names no account or no device")
      return
    }
    if (!activeUserId.isNullOrBlank() && userId != activeUserId) {
      Log.i(TAG, "wake dropped: recipient=$userId != active=$activeUserId (cross-account)")
      return
    }

    val payload = JSONObject().put("user_id", userId).put("device_id", deviceId).toString()
    if (AppVisibility.visible) {
      if (PrekeysLowBus.dispatch(payload)) {
        Log.i(TAG, "wake handed to the app in front")
      } else {
        Log.w(TAG, "wake not acted on: the app is in front with no listener; its own connect/foreground look covers it")
      }
      return
    }

    val intent = Intent(ctx, AnchatPrekeysLowTaskService::class.java)
      .putExtra(EXTRA_USER_ID, userId)
      .putExtra(EXTRA_DEVICE_ID, deviceId)
    try {
      ctx.startService(intent)
      Log.i(TAG, "wake: the app is not in front (js listening=${PrekeysLowBus.listener != null}), headless task requested")
    } catch (e: Exception) {
      // Android refused to start it (background-start limits). The pool is then
      // counted at the next launch, as before this existed — said, not swallowed.
      Log.e(TAG, "wake: headless task could not be started: ${e.message}")
    }
  }
}
