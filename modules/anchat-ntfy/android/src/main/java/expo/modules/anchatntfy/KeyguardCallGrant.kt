package expo.modules.anchatntfy

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.util.Log
import java.lang.ref.WeakReference

/**
 * Whether MainActivity may show over the keyguard, owned NATIVELY and projected onto the
 * activity at its creation, on every new intent and at every resume (AnchatNtfyPackage's
 * lifecycle listener). MainActivity carries no `showWhenLocked` in its manifest
 * (plugins/withAndroidLaunchMode.js): it is over the keyguard only while one of two facts holds,
 * and demoted at once when none does.
 *
 *  - **The launch grant**: MainActivity was launched by the call trampoline
 *    ([CallActionActivity], not exported) with a live nonce of the current [CallLaunch]. The
 *    nonce is minted natively per launch and claimed once ([CallLaunch.claimNonce]): an intent
 *    any other app builds for the exported MainActivity carries none that is live, and grants
 *    nothing. It ends with its launch, by the launch's call id: the replay settled not seated,
 *    the ring ended (`call.ended` / `call.missed` / `call.answered` elsewhere, the shade's
 *    Decline: [clear]), the ring's window is over, another call's launch replaced it. Settled
 *    SEATED, it passes to the call ([promote]).
 *  - **The call grant**: a call is seated in JS (`setShowWhenLocked(true)` at the incoming
 *    entry, [setCallHeld]); its end (`setShowWhenLocked(false)`, every end path of CallManager,
 *    the minimized call, the app leaving the foreground with no call) ends it. That is the
 *    current call's: JS holds one call at a time, and its end never touches a launch that JS has
 *    not seated (that ends by its own facts above).
 *
 * Why native (Pixel, locked): the full-screen intent reached
 * [CallActionActivity], which may show over the keyguard, and it forwarded to a MainActivity that
 * could not; JS's own `setShowWhenLocked(true)` came from a runtime that cannot run until that
 * activity resumes, which behind the keyguard it never does. The grant is applied in
 * MainActivity's `onCreate`, before its first resume. Chat content never shows over the keyguard
 * outside a call; and JS draws only the call or a neutral cover while the keyguard is locked
 * ([KeyguardState], BiometricAuthGate), whatever this grant says. Nothing it logs names the call.
 *
 * **A grant withdrawn while the keyguard is locked sends the task back** (seen on a
 * Pixel 10, Android 16: a call answered locked, then minimised). Clearing showWhenLocked on the
 * resumed, focused top activity does not bring the keyguard back: dumpsys read
 * `KeyguardShowing=true Occluded=true` with MainActivity resumed and no window flag, the app
 * over the lock screen behind nothing but JS's neutral cover, with no way out. So when a
 * projection takes the grant OFF an activity this grant had shown, and the keyguard is locked
 * (asked of the system at that moment, [KeyguardState.locked]), the task moves to the back and
 * the system's lock screen shows. That covers every withdrawal: the minimised call
 * ([setCallHeld] false), a call's end, and a launch that ended unseated or whose ring ended
 * ([endLaunch], [clear]). The call itself is held by its media foreground service
 * ([CallMediaForegroundService]), not by the activity. The way back is the system's unlock, then the app (the App Lock per its
 * setting), then the mini player. The ongoing-call notification has no content intent
 * ([CallMediaForegroundService]), so tapping it does not return to the call: out of scope here.
 *
 * A projection that finds no grant on an activity this grant never showed (an ordinary
 * creation, new intent or resume) sends nothing back, locked or not: such an activity is not
 * over the keyguard by the system's own rule (it stays behind it until the unlock), and a resume
 * that comes WITH the unlock may still read the keyguard as locked while it goes away; sending
 * the task back there would throw the user out of the app they just unlocked into. Should one
 * be visible there anyway, JS's keyguard cover is the fail-safe. A ringing call's locked launch
 * holds a grant (`show` true) and never goes back.
 */
object KeyguardCallGrant {
  private const val TAG = "AnchatKeyguardCall"

  /** The extra carrying the launch's nonce; only [AppLaunch.callSurfaceIntent] sets it. */
  const val EXTRA_NONCE = "anchat_call_launch_nonce"

  // Guarded by `this`.
  private var launchCallId: String? = null
  private var callHeld = false
  private var activity: WeakReference<Activity>? = null
  /** The last projection showed [activity] over the keyguard (its grant was on). */
  private var shownOnActivity = false

  /**
   * MainActivity was created or handed a new intent: claim the intent's nonce (taken off the
   * intent once read, so no later delivery of it grants), then show or demote the activity by
   * what holds. Called on the UI thread.
   */
  fun onLaunchIntent(activity: Activity, intent: Intent?) {
    val nonce = intent?.getStringExtra(EXTRA_NONCE)
    if (nonce != null) intent?.removeExtra(EXTRA_NONCE)
    val callId = CallLaunch.claimNonce(nonce, System.currentTimeMillis())
    if (callId != null) {
      synchronized(this) { launchCallId = callId }
      Log.i(TAG, "call.keyguard_granted")
    } else if (nonce != null) {
      Log.w(TAG, "call.keyguard_grant_refused reason=nonce_not_live")
    }
    project(activity)
  }

  /** MainActivity resumed: shown or demoted by what holds now. Called on the UI thread. */
  fun onResume(activity: Activity) {
    project(activity)
  }

  /** JS's seated call holds (true) or released (false) the keyguard. */
  fun setCallHeld(held: Boolean) {
    synchronized(this) { callHeld = held }
    Log.i(TAG, if (held) "call.keyguard_call_held" else "call.keyguard_call_released")
    reproject()
  }

  /**
   * The ring of [callId] is over ([reason]: ended, missed, answered elsewhere, declined): its
   * launch ends (the App Lock hold with it) and its launch grant goes. Another call's launch,
   * and the seated call's grant, are untouched.
   */
  fun clear(callId: String, reason: String) {
    if (callId.isBlank()) return
    CallLaunch.end(reason, callId)
    endLaunch(callId, reason)
  }

  /** The launch of [callId] ended: its grant goes, only its own. */
  fun endLaunch(callId: String, reason: String) {
    synchronized(this) {
      if (launchCallId != callId) return
      launchCallId = null
    }
    Log.i(TAG, "call.keyguard_grant_cleared reason=$reason")
    reproject()
  }

  /** The launch of [callId] settled seated: its grant passes to the seated call. */
  fun promote(callId: String) {
    synchronized(this) {
      if (launchCallId != callId) return
      launchCallId = null
      callHeld = true
    }
    Log.i(TAG, "call.keyguard_grant_promoted")
    reproject()
  }

  /**
   * Project onto the MainActivity the lifecycle last handed us (never "whatever activity is
   * current": a trampoline or a share activity is not the app). With none alive, the next
   * creation or resume projects.
   */
  private fun reproject() {
    val target = synchronized(this) { activity?.get() } ?: return
    target.runOnUiThread { project(target) }
  }

  private fun project(target: Activity) {
    var wasShown = false
    val show = synchronized(this) {
      wasShown = shownOnActivity && activity?.get() === target
      activity = WeakReference(target)
      val now = launchCallId != null || callHeld
      shownOnActivity = now
      now
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) return
    target.setShowWhenLocked(show)
    target.setTurnScreenOn(show)
    // The grant was taken off an activity it had shown, and the keyguard is locked now: the
    // keyguard stays occluded by it until it stops being visible, so it goes to the back.
    if (!show && wasShown && KeyguardState.locked(target)) {
      val moved = target.moveTaskToBack(true)
      Log.i(TAG, "call.keyguard_task_to_back moved=$moved")
    }
  }
}
