package expo.modules.anchatntfy

import android.util.Log

/**
 * Single-listener bus carrying call push events from native (foreground
 * service / trampoline activity / decline receiver) to the JS side of the
 * AnchatNtfy module. The module instance registers itself in OnCreate and
 * unregisters in OnDestroy, so a non-null listener means a live JS runtime
 * with the module loaded — callers use the boolean result to decide whether
 * the event reached JS (foreground in-app handling) or must fall back to a
 * system notification / persisted pending action.
 */
object CallEventBus {
  private const val TAG = "AnchatNtfyBus"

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
