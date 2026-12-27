package expo.modules.anchatntfy

import android.util.Log

/**
 * Single-listener bus carrying the server's DEPOSIT wake from native to the JS
 * side of the AnchatNtfy module. Its own channel, as [PrekeysLowBus]: a deposit
 * wake is another fact from a low pool, a tap or a call.
 *
 * The module registers the listener in OnStartObserving("onDepositWake") and
 * clears it in OnStopObserving, so a non-null listener means a live JS runtime
 * whose account stack pulls the mailbox. The boolean result tells the caller
 * whether the wake reached JS or must start the headless task.
 */
object DepositWakeBus {
  private const val TAG = "AnchatNtfyDepositBus"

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
