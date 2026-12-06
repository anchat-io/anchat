package expo.modules.anchatntfy

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.core.app.PictureInPictureModeChangedInfo
import androidx.core.util.Consumer
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner

/**
 * Whether the user has the app in front of them — the truth the app lock needs.
 *
 * Visible = some activity of ours is started (counted here, from every
 * activity's own start/stop) AND none of them is a picture-in-picture window. In
 * PiP the activity stays started while the user is elsewhere, so PiP counts as
 * away.
 *
 * Counted rather than read from ProcessLifecycleOwner, whose ON_STOP waits
 * ~700 ms (to ride out a rotation): a home-and-back quicker than that was never
 * reported, and with "immediately" the app reopened unlocked (186 ms). A rotation is told apart the direct way — the stopping
 * activity is changing configurations, and its replacement starts next.
 *
 * React Native's AppState is not this on Android: it follows the one React
 * activity's pause/resume, reports `background` for our own trampoline activity,
 * and DROPS events while the react instance is being re-attached
 * (`hasActiveReactInstance()` guard, facebook/react-native#32720). A dropped
 * `active` left the lock believing the app was still away, so the next real
 * leave was never recorded and the app reopened unlocked. This object hears
 * every change of both inputs, whatever JS is doing, and its value can be read
 * at any time rather than only when an event lands.
 *
 * Its PiP listeners are its own, one on every activity of ours for that
 * activity's life, and "in PiP" means any of them is — not the call module's
 * listener, which is removed at call end while the window may still be in PiP,
 * and not a single listener moved from activity to activity, which an in-process
 * activity (the image crop screen) would carry off the main one for good.
 */
object AppVisibility {
  @Volatile
  var visible: Boolean = false
    private set

  private var started = false
  /** Activities of ours between onStart and onStop. */
  private var startedCount = 0
  private var listener: ((Boolean) -> Unit)? = null
  private var observing = false

  /** One entry per live activity of ours: its PiP listener and whether it is in PiP. */
  private class Tracked(val listener: Consumer<PictureInPictureModeChangedInfo>) {
    var inPip = false
  }
  private val tracked = HashMap<ComponentActivity, Tracked>()

  private val activityCallbacks = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = attach(activity)
    override fun onActivityDestroyed(activity: Activity) = detach(activity)
    override fun onActivityStarted(activity: Activity) {
      startedCount++
      started = true
      recompute()
    }
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {
      startedCount = maxOf(0, startedCount - 1)
      // A rotation stops the activity to start its replacement at once: not a
      // leave, and reported as one it would lock a user turning the phone.
      if (startedCount == 0 && !activity.isChangingConfigurations) {
        started = false
        recompute()
      }
    }
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
  }

  /** Every change is reported, the first computed value included. */
  private fun recompute() {
    val next = started && tracked.values.none { it.inPip }
    if (next == visible) return
    visible = next
    listener?.invoke(next)
  }

  private fun attach(activity: Activity) {
    val comp = activity as? ComponentActivity ?: return
    if (tracked.containsKey(comp)) return
    lateinit var entry: Tracked
    entry = Tracked(Consumer { info ->
      entry.inPip = info.isInPictureInPictureMode
      recompute()
    })
    entry.inPip = comp.isInPictureInPictureMode
    comp.addOnPictureInPictureModeChangedListener(entry.listener)
    tracked[comp] = entry
    recompute()
  }

  private fun detach(activity: Activity) {
    val comp = activity as? ComponentActivity ?: return
    val entry = tracked.remove(comp) ?: return
    comp.removeOnPictureInPictureModeChangedListener(entry.listener)
    recompute()
  }

  /** Start observing (idempotent). Lifecycles are touched on the main thread. */
  fun start(app: Application, current: Activity?) {
    Handler(Looper.getMainLooper()).post {
      if (observing) return@post
      observing = true
      app.registerActivityLifecycleCallbacks(activityCallbacks)
      // The count starts from what is on screen now: the activities started
      // before this ran are not replayed to the callbacks. ProcessLifecycleOwner
      // answers "is any started" for that moment; the callbacks count from here.
      started = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
      startedCount = if (started) 1 else 0
      current?.let { attach(it) }
      recompute()
    }
  }

  fun setListener(l: ((Boolean) -> Unit)?) {
    listener = l
  }
}
