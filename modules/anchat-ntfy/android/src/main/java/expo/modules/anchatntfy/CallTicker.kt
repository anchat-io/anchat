package expo.modules.anchatntfy

import android.os.Handler
import android.os.Looper

/**
 * A steady tick for a live call that keeps running while the Activity is
 * paused (in picture-in-picture, or behind another app).
 *
 * WHY native: React Native's JS timers stop while the host Activity is paused.
 * JavaTimerManager drives setTimeout/setInterval from Choreographer frame
 * callbacks and removes them on onHostPause (unless a headless JS task runs),
 * and PiP is a paused Activity. A group call's heartbeat on a JS setInterval
 * therefore never beat in PiP, and the server's reaper left the device SILENT
 * after 90 s. JavaScript itself keeps running there — it
 * answers native events (the WebSocket, this tick) — only its timers are held.
 * A main-looper Handler, like PipOverlay's duration timer, keeps ticking.
 *
 * One ticker per process: a call is one at a time. start() replaces a running
 * one; stop() is idempotent.
 */
object CallTicker {
  private val handler = Handler(Looper.getMainLooper())
  private var tick: Runnable? = null

  @Synchronized
  fun start(intervalMs: Long, onTick: () -> Unit) {
    stop()
    val r =
      object : Runnable {
        override fun run() {
          onTick()
          handler.postDelayed(this, intervalMs)
        }
      }
    tick = r
    handler.postDelayed(r, intervalMs)
  }

  @Synchronized
  fun stop() {
    tick?.let { handler.removeCallbacks(it) }
    tick = null
  }
}
