package expo.modules.anchatntfy

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log

/**
 * Transparent trampoline for incoming-call notification ACTIVITY actions
 * (Accept, content tap, and the full-screen intent). Android 12+ blocks
 * "notification trampolines" — starting an activity from a receiver/service
 * after a notification tap — so the user-visible actions must launch an
 * activity DIRECTLY; this one does the native bookkeeping and immediately
 * forwards to MainActivity:
 *
 *   1. persist the action+payload (JS consumes it via
 *      AnchatNtfy.consumePendingCallAction after boot — the payload travels
 *      WITH the action, no cross-time stash needed),
 *   2. best-effort live event when JS is already running,
 *   3. dismiss the ringing notification on accept,
 *   4. launch MainActivity and finish.
 *
 * Theme.NoDisplay (manifest) requires finish() before onResume — done in
 * onCreate.
 */
class CallActionActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    try {
      val action = intent?.getStringExtra(CallNotifications.EXTRA_ACTION)
        ?: CallNotifications.ACTION_OPEN
      val payload = intent?.getStringExtra(CallNotifications.EXTRA_PAYLOAD) ?: ""
      val callId = intent?.getStringExtra(CallNotifications.EXTRA_CALL_ID) ?: ""

      // The nonce MainActivity's launch carries: minted here, natively, for this launch only.
      var nonce: String? = null
      if (payload.isNotBlank()) {
        // Begun before JS can hear the action, so whatever JS reads or settles comes after it:
        // until it settles the App Lock does not prompt over the call (CallLaunch).
        nonce = CallLaunch.begin(callId, payload, System.currentTimeMillis())
        CallNotifications.persistPendingAction(this, action, payload)
        CallNotifications.dispatchToJs(action, payload)
      }
      if (action == CallNotifications.ACTION_ACCEPT && callId.isNotBlank()) {
        CallNotifications.cancel(this, callId)
      }

      // Reuse the ONE MainActivity (onNewIntent), never spawn a second instance —
      // see AppLaunch. A second root caused the "multiple NavigationContainers"
      // mid-call re-bootstrap on Android.
      // With the launch's nonce: the call screen shows over the keyguard (KeyguardCallGrant).
      AppLaunch.callSurfaceIntent(this, nonce)?.let { startActivity(it) }
    } catch (e: Exception) {
      Log.w("AnchatNtfyCall", "CallActionActivity failed: ${e.javaClass.simpleName}")
    } finally {
      finish()
    }
  }
}
