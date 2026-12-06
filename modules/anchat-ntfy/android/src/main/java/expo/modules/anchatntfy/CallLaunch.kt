package expo.modules.anchatntfy

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.security.SecureRandom
import org.json.JSONObject

/**
 * "This launch of the app is for a ringing call, and what becomes of it is not known yet": the
 * fact the App Lock waits on (Seeker, a true cold start: the call's
 * trampoline launched MainActivity over the keyguard, the JS booted from nothing, and the App
 * Lock asked for the fingerprint in front of the call before the call was seated from the
 * persisted action, so "the call covers the app" was still false).
 *
 * Begun by [CallActionActivity] (Open, Accept, the full-screen intent), before it launches
 * MainActivity, so any JS that reads it reads it begun. The launch also mints the per-launch
 * NONCE the trampoline puts on MainActivity's intent: the keyguard grant is given only to an
 * intent that carries a live nonce of the current launch ([claimNonce], [KeyguardCallGrant]),
 * never to an extra any app could set on the exported MainActivity.
 *
 * The App Lock hold and the launch's keyguard grant END TOGETHER, here, and only for their own
 * call ([end] takes the call id): a late end for call A never ends call B's launch or grant.
 * It ends on a FACT, never a timer of ours:
 *
 *  - JS's replay of the action settled it ([settle], by the launch's call id): seated (the grant
 *    passes to the seated call, [KeyguardCallGrant.promote]; its surface keeps the lock down by
 *    its own rule), or refused, stale, dropped or another account's (the grant ends);
 *  - the ring ended natively (`call.ended` / `call.missed` / `call.answered` elsewhere, the
 *    notification's Decline): [KeyguardCallGrant.clear] with the call id;
 *  - the ring's own window is over: a ring rings [CallNotifications.STALE_INVITE_MS] from its own
 *    start (the envelope's `timestamp`, the time the stale guards on both sides read), or from the
 *    tap where the ring states no start (a ring posted before the first unlock). Past it the
 *    replay finds the action stale anyway. The window is never longer than that from now, so a
 *    start stamped in the future cannot stretch it. NATIVE owns this end: one wake-up at the
 *    window's end ([armWindowEnd]) ends it and tells the listener, and every read judges it
 *    again ([current]), so a wake-up delayed by deep sleep is caught by the next read (the screen
 *    coming on reads it, [KeyguardState]). JS never arms a timer for it.
 *
 * While it holds, the App Lock draws its neutral cover and never its prompt; when it ends the lock
 * gates as normal at once. Nothing it logs names the call.
 */
object CallLaunch {
  private const val TAG = "AnchatCallLaunch"
  private const val NONCE_BYTES = 16

  /** Reasons, as logged. [SEATED] is the one end that passes the grant on instead of ending it. */
  const val SEATED = "seated"

  /**
   * The unsettled launch: its call, the end of its ring's window, and the nonces minted for its
   * MainActivity launches not claimed yet (Open then Accept may each launch once).
   */
  data class Pending(val callId: String, val untilMs: Long, val nonces: Set<String>)

  // Guarded by `this`.
  private var pending: Pending? = null

  /** Told of every change; non-null exactly while a JS listener exists (the module's). */
  @Volatile var listener: (() -> Unit)? = null

  private val random = SecureRandom()
  private val main by lazy { Handler(Looper.getMainLooper()) }
  private val windowEnd = Runnable { judgeWindow(System.currentTimeMillis()) }

  /**
   * Begin (or renew, for the same call) the launch; returns the nonce MainActivity's launch
   * carries, or null for a launch that names no call (nothing is begun, nothing is granted).
   */
  fun begin(callId: String, payload: String, nowMs: Long): String? {
    if (callId.isBlank()) return null
    val ringStart = try {
      JSONObject(payload).optLong("timestamp", 0L)
    } catch (_: Exception) {
      0L
    }
    val from = if (ringStart > 0L) minOf(ringStart, nowMs) else nowMs
    val untilMs = from + CallNotifications.STALE_INVITE_MS
    val nonce = newNonce()
    val replaced: Pending?
    synchronized(this) {
      val previous = pending
      replaced = if (previous != null && previous.callId != callId) previous else null
      val kept = if (previous != null && previous.callId == callId) previous.nonces else emptySet()
      pending = Pending(callId, untilMs, kept + nonce)
    }
    // Another call's launch is over: its grant goes with it (only its own).
    if (replaced != null) KeyguardCallGrant.endLaunch(replaced.callId, "launch_replaced")
    armWindowEnd(untilMs - nowMs)
    Log.i(TAG, "call.launch_began ring_start=${if (ringStart > 0L) "stated" else "unstated"}")
    listener?.invoke()
    return nonce
  }

  /**
   * The call whose live launch minted [nonce], or null: no nonce, no launch, another launch's,
   * already claimed, or the ring's window is over. A nonce is claimed once.
   */
  fun claimNonce(nonce: String?, nowMs: Long): String? {
    if (nonce.isNullOrBlank()) return null
    val p = current(nowMs) ?: return null
    synchronized(this) {
      val now = pending ?: return null
      if (now.callId != p.callId || nonce !in now.nonces) return null
      pending = now.copy(nonces = now.nonces - nonce)
      return now.callId
    }
  }

  /** The unsettled launch, or null: none, settled, or its ring's window is over. */
  fun current(nowMs: Long): Pending? {
    val p = synchronized(this) { pending } ?: return null
    if (nowMs >= p.untilMs) {
      end("ring_window_over", p.callId)
      return null
    }
    return p
  }

  /**
   * JS's replay settled the launch of [callId]. [seated]: a call is seated now (the grant passes
   * to it, and its own end clears it); otherwise the keyguard grant ends here too. A settle for
   * a launch that is no longer the current one changes nothing.
   */
  fun settle(callId: String, seated: Boolean) {
    end(if (seated) SEATED else "not_seated", callId)
  }

  /**
   * The launch of [callId] is over: the App Lock gates as normal from now, and the launch's
   * keyguard grant ends with it (or, [SEATED], passes to the seated call). Another call's launch
   * is untouched. True when it ended one.
   */
  fun end(reason: String, callId: String): Boolean {
    synchronized(this) {
      val p = pending ?: return false
      if (p.callId != callId) return false
      pending = null
    }
    main.removeCallbacks(windowEnd)
    if (reason == SEATED) {
      KeyguardCallGrant.promote(callId)
    } else {
      KeyguardCallGrant.endLaunch(callId, reason)
    }
    Log.i(TAG, "call.launch_settled reason=$reason")
    listener?.invoke()
    return true
  }

  /** The window's own end, judged by the wall clock the window was stated in. */
  private fun judgeWindow(nowMs: Long) {
    val p = current(nowMs) ?: return
    // Woken before the wall clock reached it (the clock was set back): wait out the rest.
    armWindowEnd(p.untilMs - nowMs)
  }

  private fun armWindowEnd(inMs: Long) {
    main.removeCallbacks(windowEnd)
    main.postDelayed(windowEnd, inMs.coerceAtLeast(0L))
  }

  private fun newNonce(): String {
    val bytes = ByteArray(NONCE_BYTES)
    random.nextBytes(bytes)
    return bytes.joinToString("") { "%02x".format(it) }
  }
}
