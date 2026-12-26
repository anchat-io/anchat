package expo.modules.anchatntfy

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.ToneGenerator
import android.net.Uri
import android.os.Handler
import android.util.Log

/**
 * The tones of a system-owned call, the same sounds today's audio library plays: the placed
 * call's ringback (the bundled looping asset, on the voice-communication usage) and the short
 * "did not get through" tone a placed call ends with when the other side declined or was busy.
 *
 * Runs on [CallTelecom]'s thread ([handler]). A tone that cannot be made is logged and skipped:
 * the call goes on without it.
 */
internal class SystemCallTones(private val app: Context, private val handler: Handler) {
  private var ringback: MediaPlayer? = null
  private var ringbackReady = false
  private var ringbackWanted = false
  private var terminal: ToneGenerator? = null
  private var terminalDone: Runnable? = null

  /**
   * Prepares the ringback without waiting for it: the call's add is not held up, and the sound
   * starts the moment the call is dialing and the ringback is wanted.
   */
  fun prepareRingback() {
    if (ringback != null) return
    val res = app.resources.getIdentifier(RINGBACK_RESOURCE, "raw", app.packageName)
    if (res == 0) {
      Log.w(TAG, "ringback_missing")
      return
    }
    try {
      val player = MediaPlayer()
      player.setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
          .build(),
      )
      player.setDataSource(app, Uri.parse("android.resource://${app.packageName}/$res"))
      player.isLooping = true
      player.setOnErrorListener { _, what, _ ->
        Log.w(TAG, "ringback_error what=$what")
        true
      }
      player.setOnPreparedListener {
        if (ringback !== it) return@setOnPreparedListener
        ringbackReady = true
        if (ringbackWanted) start(it)
      }
      ringback = player
      player.prepareAsync()
    } catch (e: Exception) {
      Log.w(TAG, "ringback_failed ${e.javaClass.simpleName}")
      releaseRingback()
    }
  }

  /** Whether the ringback should sound now (the call is dialing and the app asks for it). */
  fun ringback(on: Boolean) {
    ringbackWanted = on
    val player = ringback ?: return
    if (!ringbackReady) return
    if (on) start(player) else pause(player)
  }

  fun releaseRingback() {
    ringbackWanted = false
    ringbackReady = false
    val player = ringback ?: return
    ringback = null
    try {
      player.stop()
    } catch (_: Exception) {}
    try {
      player.release()
    } catch (_: Exception) {}
  }

  /**
   * Plays the ending tone for [TERMINAL_MS], then runs [done] (the disconnect). A tone that cannot
   * be made runs [done] at once.
   */
  fun playTerminal(done: () -> Unit) {
    cutTerminal()
    val tone = try {
      ToneGenerator(AudioManager.STREAM_VOICE_CALL, TERMINAL_VOLUME)
    } catch (e: RuntimeException) {
      Log.w(TAG, "terminal_tone_failed ${e.javaClass.simpleName}")
      null
    }
    if (tone == null) {
      done()
      return
    }
    terminal = tone
    try {
      tone.startTone(ToneGenerator.TONE_SUP_RADIO_NOTAVAIL)
    } catch (e: RuntimeException) {
      Log.w(TAG, "terminal_tone_failed ${e.javaClass.simpleName}")
    }
    val finish = Runnable {
      terminalDone = null
      stopTerminal()
      done()
    }
    terminalDone = finish
    handler.postDelayed(finish, TERMINAL_MS)
  }

  /** A new call cuts the ending tone of the last one short: its disconnect runs now. */
  fun cutTerminal() {
    val finish = terminalDone ?: return
    handler.removeCallbacks(finish)
    finish.run()
  }

  private fun stopTerminal() {
    val tone = terminal ?: return
    terminal = null
    try {
      tone.stopTone()
    } catch (_: Exception) {}
    try {
      tone.release()
    } catch (_: Exception) {}
  }

  private fun start(player: MediaPlayer) {
    try {
      if (!player.isPlaying) player.start()
    } catch (e: Exception) {
      Log.w(TAG, "ringback_start_failed ${e.javaClass.simpleName}")
    }
  }

  private fun pause(player: MediaPlayer) {
    try {
      if (player.isPlaying) {
        player.pause()
        player.seekTo(0)
      }
    } catch (_: Exception) {}
  }

  private companion object {
    const val TAG = "AnchatSystemCall"
    const val RINGBACK_RESOURCE = "incallmanager_ringback"
    const val TERMINAL_MS = 4_000L
    const val TERMINAL_VOLUME = 100
  }
}
