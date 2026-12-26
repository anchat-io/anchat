package expo.modules.anchatntfy

import android.util.Log

/**
 * The app's task was removed (swiped away from Recents) while a call's media service ran.
 * The call must end as a hang-up — its leave and its end frames sent by the JavaScript, which
 * is still alive in this process (the foreground service keeps it) — not run on with no screen
 * and an open microphone. Told to JS while a listener exists; nothing to tell otherwise.
 */
object CallTaskRemoved {
  private const val TAG = "AnchatCallMedia"

  @Volatile
  var listener: (() -> Unit)? = null

  /** Whether JS heard it: with no listener nobody will end the call, so its owner must. */
  fun dispatch(): Boolean {
    val l = listener
    if (l == null) {
      Log.w(TAG, "task removed during a call, no JS listener")
      return false
    }
    Log.i(TAG, "task removed during a call: told to JS")
    l()
    return true
  }
}
