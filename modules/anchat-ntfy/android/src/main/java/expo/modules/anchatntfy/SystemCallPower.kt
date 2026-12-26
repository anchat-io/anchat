package expo.modules.anchatntfy

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.view.WindowManager
import java.lang.ref.WeakReference

/**
 * What keeps a system-owned call alive and the screen right, the duties today's audio library
 * takes on for a call it runs: the CPU awake for the whole call (so a call in a pocket does not
 * stop when the screen goes off), the screen dark while the phone is at the ear (only while the
 * call is on the earpiece), and the screen kept on while the app shows the call.
 *
 * One instance per system session, owned by [CallTelecom]: taken when the session begins and
 * released by its one close. Nothing here outlives the process: the OS releases a dead
 * process's wake locks.
 */
internal class SystemCallPower(private val app: Context, private val activity: () -> Activity?) {
  private val main = Handler(Looper.getMainLooper())
  private var cpu: PowerManager.WakeLock? = null
  private var ear: PowerManager.WakeLock? = null
  private var screenOnActivity: WeakReference<Activity>? = null

  fun holdCpu() {
    if (cpu?.isHeld == true) return
    try {
      val pm = app.getSystemService(PowerManager::class.java) ?: return
      val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, CPU_TAG)
      lock.setReferenceCounted(false)
      lock.acquire()
      cpu = lock
    } catch (e: Exception) {
      Log.w(TAG, "cpu_hold_failed ${e.javaClass.simpleName}")
    }
  }

  fun releaseCpu() {
    try {
      cpu?.let { if (it.isHeld) it.release() }
    } catch (e: Exception) {
      Log.w(TAG, "cpu_release_failed ${e.javaClass.simpleName}")
    }
    cpu = null
  }

  /** Held exactly while the call's settled endpoint is the earpiece. */
  fun ear(on: Boolean) {
    if (on) {
      if (ear?.isHeld == true) return
      try {
        val pm = app.getSystemService(PowerManager::class.java) ?: return
        if (!pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return
        val lock = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, EAR_TAG)
        lock.setReferenceCounted(false)
        lock.acquire()
        ear = lock
      } catch (e: Exception) {
        Log.w(TAG, "ear_hold_failed ${e.javaClass.simpleName}")
      }
    } else {
      try {
        // The screen comes back only once the phone has left the ear.
        ear?.let { if (it.isHeld) it.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY) }
      } catch (e: Exception) {
        Log.w(TAG, "ear_release_failed ${e.javaClass.simpleName}")
      }
      ear = null
    }
  }

  /**
   * The window flag on the app's current activity, from the session's start to its close. Only a
   * flag this session set is cleared: one the window already had is someone else's.
   */
  fun keepScreenOn(on: Boolean) {
    main.post {
      try {
        if (on) {
          val a = activity() ?: return@post
          val flags = a.window.attributes.flags
          if (flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON != 0) return@post
          a.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          screenOnActivity = WeakReference(a)
        } else {
          screenOnActivity?.get()?.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          screenOnActivity = null
        }
      } catch (e: Exception) {
        Log.w(TAG, "screen_flag_failed ${e.javaClass.simpleName}")
      }
    }
  }

  private companion object {
    const val TAG = "AnchatSystemCall"
    const val CPU_TAG = "anchat:call"
    const val EAR_TAG = "anchat:call_ear"
  }
}
