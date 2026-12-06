package expo.modules.anchatntfy

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/**
 * A security alert handed to the position task is OWED until the task settles it.
 *
 * The alert names no device, only its position `p` on the account's own topic;
 * the phone approving a QR link must not announce the alert about the very device it links, and
 * only the app can read which device is at `p`. So a `security_alert` with a position goes to the
 * task like any position wake ([PositionWake]). Unlike a message, an alert must NEVER be lost on
 * the way: the task settles it by posting it (`postResolvedWake`) or by naming it the own-link
 * join (`dropOwnLinkAlert`); anything else — a task Android never started, a JavaScript task that
 * threw before it posted, one the headless timeout ended, a React context that never came up — is
 * caught by the deadline here, which posts the native "Security alert" composition as before.
 *
 * Keyed by the account and the position: a redelivered wake (same `p`) is one alert, settled once.
 * The deadline is past the task's own timeout ([PositionWake.TASK_TIMEOUT_MS]) so a task that runs
 * settles first. Held in memory: a process killed inside the window takes the entry with it (the
 * headless service holds a wake lock while its task runs, so that is a process Android killed
 * outright); nothing here can outlive the process it was owed in.
 */
object SecurityAlertOwed {
  private const val TAG = "AnchatSecurityAlert"

  /** The task's timeout and 5 s for its end to be said. */
  const val FALLBACK_AFTER_MS = PositionWake.TASK_TIMEOUT_MS + 5_000L

  private class Owed(
    val ctx: Context,
    val userId: String,
    val wake: JSONObject,
    val body: String,
    val ntfyId: String,
  )

  private val owed = ConcurrentHashMap<String, Owed>()
  private val main by lazy { Handler(Looper.getMainLooper()) }

  private fun key(userId: String, p: Long) = "$userId:$p"

  /** The alert at [p] for [userId] is handed to the task: posted at the deadline unless settled. */
  fun owe(ctx: Context, userId: String, p: Long, wake: JSONObject, body: String, ntfyId: String) {
    val k = key(userId, p)
    val entry = Owed(ctx.applicationContext, userId, wake, body, ntfyId)
    owed[k] = entry
    main.postDelayed({
      // Only this entry: a redelivered wake's own entry has its own deadline.
      if (owed.remove(k, entry)) {
        // MUTATION: the deadline logs and stops — a task that died leaves the alert untold.
        Log.w(TAG, "security_alert.fallback: the task did not settle the alert: posting it natively")
        compose(entry)
      }
    }, FALLBACK_AFTER_MS)
  }

  /** The task settled the alert at [p] (posted it, or named it the own-link join). True when it was owed. */
  fun settle(userId: String, p: Long): Boolean = owed.remove(key(userId, p)) != null

  /** The push id of the alert owed at [p]: the task's post replaces the same notification. */
  fun ntfyIdOf(userId: String, p: Long): String? = owed[key(userId, p)]?.ntfyId

  /**
   * Every task of the position service has ended ([AnchatWakePositionTaskService.onDestroy]): an
   * alert still owed was not settled by any of them (a task that threw, timed out, or posted
   * nothing), so it is posted NOW, while the service still runs, not at a deadline an uptime timer
   * may reach only after the phone wakes from deep sleep.
   */
  fun flushAll() {
    for ((k, entry) in owed.entries.toList()) {
      if (owed.remove(k, entry)) {
        Log.w(TAG, "security_alert.fallback: the tasks ended without settling the alert: posting it natively")
        compose(entry)
      }
    }
  }

  /** Composed for the account signed in NOW: a switch inside the window is the composer's guard. */
  private fun compose(e: Owed) {
    WakeDispatch.ensureChannels(e.ctx)
    WakeComposer.handle(
      e.ctx, e.userId, e.wake, e.body, e.ntfyId, WakeDispatch.appName(e.ctx), WakeDispatch.activeUser(e.ctx),
      WakeDispatch.nextNotificationId(),
    )
  }
}
