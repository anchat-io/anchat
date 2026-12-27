package expo.modules.anchatntfy

import android.util.Log

/**
 * Single-listener bus carrying the server's low-prekey-pool WAKE from native (the
 * ntfy foreground service) to the JS side of the AnchatNtfy module.
 * Mirror of [MessageEventBus] and [CallEventBus], on its own channel: the message
 * bus carries a notification TAP, and a wake is another fact — one handler for
 * both would have to tell them apart by a string.
 *
 * The module registers the listener in OnStartObserving("onPrekeysLow") and
 * clears it in OnStopObserving, so a non-null listener means a live JS runtime
 * whose account stack is listening. The boolean result tells the caller whether
 * the wake reached JS (the running keeper looks). Asked only with the app in
 * front ([PrekeysLowWake.handle]): behind, a live listener's timers are stopped
 * and the headless task is started instead.
 */
object PrekeysLowBus {
  private const val TAG = "AnchatNtfyPrekeysBus"

  @Volatile
  var listener: ((payload: String) -> Unit)? = null

  /** Returns true only when a listener was registered AND accepted the wake. */
  fun dispatch(payload: String): Boolean {
    val l = listener ?: return false
    return try {
      l(payload)
      true
    } catch (e: Exception) {
      Log.w(TAG, "dispatch failed: ${e.javaClass.simpleName}")
      false
    }
  }
}
