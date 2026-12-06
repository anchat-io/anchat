package expo.modules.anchatntfy

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Whether the device's keyguard is locked, as a FACT JS reads and hears change: the App Lock's
 * cover decision rests on it (BiometricAuthGate): while the keyguard is locked the app draws
 * only the call surface or the neutral cover, whatever the App Lock setting, its method unable
 * to gate included. A grant to show over the keyguard ([KeyguardCallGrant]) is for a call, never
 * for chats.
 *
 * Read from [KeyguardManager.isKeyguardLocked] every time, never cached as the answer: [locked]
 * asks the system. The receiver only says WHEN to ask again: the screen going off or on (the
 * keyguard locks with the screen, or by its own timeout while it is off, and is seen at the next
 * screen-on) and the user dismissing it (`USER_PRESENT`); the activity coming to the front or
 * leaving it asks too ([recheck], from the module).
 *
 * EVERY ask is told, with the value it read, never only a change from the last value told
 * (Pixel: "Your phone is locked" stayed up for eight minutes after the PIN).
 * JS also reads the fact directly (`isKeyguardLocked`, at mount and at subscribe), so what this
 * object last told is not what JS holds: the keyguard locked after the screen went off with no
 * broadcast, JS read `true` directly, the last value told was still `false`, and the unlock's
 * `false` was judged "no change" and never sent. The asks are a handful a minute at most, and a
 * repeated value is a no-op in the hook (`setState` of the same boolean).
 * A screen-on also judges the call launch's window again ([CallLaunch.current]): its native
 * wake-up runs on uptime, which deep sleep stops.
 */
object KeyguardState {
  private const val TAG = "AnchatKeyguard"

  /** Told of every change; non-null exactly while a JS listener exists (the module's). */
  @Volatile var listener: ((Boolean) -> Unit)? = null

  /** The last value read by [recheck]: for the log line only, never to decide whether to tell. */
  @Volatile private var lastTold: Boolean? = null
  @Volatile private var app: Context? = null

  private val receiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      CallLaunch.current(System.currentTimeMillis())
      recheck()
    }
  }

  /** Start hearing the system's screen and unlock broadcasts (once per process). */
  @Synchronized
  fun start(context: Context) {
    if (app != null) return
    val appContext = context.applicationContext
    app = appContext
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_SCREEN_OFF)
      addAction(Intent.ACTION_SCREEN_ON)
      addAction(Intent.ACTION_USER_PRESENT)
    }
    // System broadcasts only: nothing another app sends reaches it.
    ContextCompat.registerReceiver(appContext, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    lastTold = locked(appContext)
  }

  /** The keyguard's state now, asked of the system. */
  fun locked(context: Context): Boolean {
    val km = context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
    return km.isKeyguardLocked
  }

  /** Ask again and tell the listener what was read, changed or not (see above). */
  fun recheck() {
    val ctx = app ?: return
    val now = locked(ctx)
    if (lastTold != now) Log.i(TAG, "keyguard.changed locked=$now")
    lastTold = now
    listener?.invoke(now)
  }
}
