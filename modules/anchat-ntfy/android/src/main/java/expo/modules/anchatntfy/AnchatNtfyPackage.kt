package expo.modules.anchatntfy

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.ViewTreeObserver
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityLifecycleListener
import java.util.Collections
import java.util.WeakHashMap

/**
 * Hooks MainActivity's own lifecycle (Expo's ReactActivityDelegate), so whether it shows over
 * the keyguard is decided natively before it resumes ([KeyguardCallGrant]): at its creation (a
 * cold start or a destroyed activity), on a new intent (an activity alive behind the keyguard)
 * and at every resume. An incoming call's launch with a live nonce is granted; anything else is
 * demoted unless a grant already holds. The manifest grants nothing (withAndroidLaunchMode.js).
 *
 * The window's focus also asks the keyguard again ([KeyguardState.recheck]). It is the one signal
 * that comes AFTER the keyguard has gone (Pixel): the resume and the system's
 * `USER_PRESENT` both arrive while the keyguard is still going away, `isKeyguardLocked` still
 * answers true to both, and nothing asked again, so "Your phone is locked" stayed up over an
 * unlocked phone. The window regains focus only once the keyguard no longer covers it.
 */
class AnchatNtfyPackage : Package {
  override fun createReactActivityLifecycleListeners(
    activityContext: Context,
  ): List<ReactActivityLifecycleListener> {
    val activity = activityContext as? Activity ?: return emptyList()
    return listOf(
      object : ReactActivityLifecycleListener {
        override fun onCreate(activity: Activity, savedInstanceState: Bundle?) {
          KeyguardCallGrant.onLaunchIntent(activity, activity.intent)
        }

        override fun onNewIntent(intent: Intent): Boolean {
          KeyguardCallGrant.onLaunchIntent(activity, intent)
          return false
        }

        override fun onResume(activity: Activity) {
          KeyguardCallGrant.onResume(activity)
          listenToWindowFocus(activity)
        }
      },
    )
  }

  /**
   * One focus listener per window, so a resume never adds a second. The windows are held weakly:
   * a destroyed activity's window is not kept alive by this set.
   */
  private val focusHeard: MutableSet<View> = Collections.newSetFromMap(WeakHashMap())

  private fun listenToWindowFocus(activity: Activity) {
    val decor = activity.window?.decorView ?: return
    synchronized(focusHeard) { if (!focusHeard.add(decor)) return }
    decor.viewTreeObserver.addOnWindowFocusChangeListener(
      ViewTreeObserver.OnWindowFocusChangeListener { KeyguardState.recheck() },
    )
  }
}
