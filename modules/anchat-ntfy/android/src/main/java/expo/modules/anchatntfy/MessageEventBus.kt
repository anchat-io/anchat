package expo.modules.anchatntfy

import android.util.Log

/**
 * Single-listener bus carrying message-notification TAP events from native (the
 * MessageTapActivity trampoline) to the JS side of the AnchatNtfy module. Mirror
 * of [CallEventBus]: the module registers itself in OnStartObserving and clears
 * it in OnStopObserving, so a non-null listener means a live JS runtime with a
 * subscriber attached. The boolean result tells the caller whether the tap
 * reached JS (foreground/warm — JS navigates immediately) or must fall back to
 * the persisted pending-tap (cold start — JS consumes it on launch).
 */
object MessageEventBus {
  private const val TAG = "AnchatNtfyMsgBus"

  @Volatile
  var listener: ((event: String, payload: String) -> Unit)? = null

  /** Returns true only when a listener was registered AND accepted the event. */
  fun dispatch(event: String, payload: String): Boolean {
    val l = listener ?: return false
    return try {
      l(event, payload)
      true
    } catch (e: Exception) {
      Log.w(TAG, "dispatch failed: ${e.javaClass.simpleName}")
      false
    }
  }
}
