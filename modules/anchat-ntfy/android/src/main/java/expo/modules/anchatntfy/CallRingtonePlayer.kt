package expo.modules.anchatntfy

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log

/**
 * Plays the incoming-call ringtone + vibration as the app's OWN sound source.
 * A FIRED full-screen-intent does not play the notification channel sound, so
 * the call notification channel is intentionally SILENT (sound=null) and this is
 * the single ring source. Started when the incoming-call notification is
 * posted or by JS (ringFor); stopped by the owning call's cancel (every
 * accept/decline/end path), by stopActiveRing (the in-app overlay's answer or
 * decline), or by a self-timeout backstop for the ring-window auto-dismiss. Respects ringer mode (silent → nothing, vibrate → vibrate only).
 *
 * ONE RING, ONE OWNER. The ring belongs to the call that started it, and only
 * that call's cancel stops it (stopFor): a device ringing for A refuses B as
 * busy, and dismissing B must not silence A. The owner lives HERE, set and
 * cleared under the same lock as the ring itself, so it cannot outlive it — the
 * self-timeout, or any other stop, clears both. Kept beside the ring in
 * CallNotifications, it survived a timed-out ring for hours and the next call's
 * decline could no longer stop that call's own ring.
 *
 * DURING ANOTHER CALL the ring is the soft call-waiting tone, not the ringtone: a phone call (or
 * any call holding the audio, read from the audio mode, no permission) is in progress, so the
 * user hears beeps in the ear as the phone's own call waiting sounds, on the voice-call stream at
 * the system's call-waiting volume, with no vibration and no focus request. It plays in every
 * ringer mode: it is in the call the user is listening to, not the loud ringer, so the ringer
 * mode does not silence it. The kind follows the audio mode while it rings — a phone call answered
 * during an AnChat ring turns the ringtone into the tone, one that ends turns it back — except
 * while a call of our own holds the audio ([CallTelecom.ownCallAudio]: being set up, running, or
 * ending), which sets the mode itself; when ours lets it go the mode is read again. The flips run
 * on the ring's own thread, never the main one (a ringtone is prepared there). With no other call
 * the ring is exactly the ringtone and vibration above.
 */
object CallRingtonePlayer {
  private const val TAG = "AnchatCallRing"
  // Backstop: a ring-timeout dismisses the notification without a cancel() call.
  private const val SELF_TIMEOUT_MS = 60_000L
  private val VIBE_PATTERN = longArrayOf(0, 1000, 800, 1000, 800)
  /** The system's own call-waiting volume, relative to the voice-call stream. */
  private const val WAITING_TONE_VOLUME = 80

  private enum class Kind { FULL, WAITING }

  // `ringing` is the idempotency latch, independent of whether a sound source
  // actually materialized (SILENT mode, or no vibrator hardware, both leave
  // player+vibrator null) — so a re-delivered invite's 2nd start() is a true
  // no-op rather than re-running the whole start path.
  private var ringing = false
  /** The call this ring is for; null exactly when nothing rings. */
  private var owner: String? = null
  private var player: MediaPlayer? = null
  private var vibrator: Vibrator? = null
  private var audioManager: AudioManager? = null
  private var focusRequest: AudioFocusRequest? = null
  private var kind = Kind.FULL
  private var waitingTone: ToneGenerator? = null
  private var ringContext: Context? = null
  private var modeListener: AudioManager.OnModeChangedListener? = null
  private val mainHandler = Handler(Looper.getMainLooper())
  /** Where the ring follows the audio mode: off the main thread. */
  private val ringHandler by lazy { Handler(HandlerThread("anchat-ring").also { it.start() }.looper) }
  /** Bumped by every start: a timeout names the ring it was set for. */
  private var generation = 0L
  private var timeoutRunnable: Runnable? = null

  /**
   * Ring for `callId`. Idempotent: while a ring plays, a second start (the same
   * call re-delivered, or another call arriving) changes nothing — that call
   * does not take the ring over.
   */
  @Synchronized
  fun start(ctx: Context, callId: String) {
    if (ringing) return // already ringing — idempotent
    ringing = true
    owner = callId
    generation++
    val appCtx = ctx.applicationContext
    val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    audioManager = am
    ringContext = appCtx
    kind = kindFor(am.mode)
    play(appCtx, am)
    followMode(am, generation)
    timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    val forGeneration = generation
    val timeout = Runnable { stopIfStill(forGeneration) }
    timeoutRunnable = timeout
    mainHandler.postDelayed(timeout, SELF_TIMEOUT_MS)
  }

  private fun play(appCtx: Context, am: AudioManager) {
    if (kind == Kind.WAITING) {
      // Only the tone, in the call's own audio, whatever the ringer mode: no vibration, no
      // focus taken from the call.
      startWaitingTone()
      return
    }
    // Acquire RINGTONE audio focus BEFORE playing. This is load-bearing: without
    // it, the moment another component (InCallManager / expo-av) grabs
    // USAGE_VOICE_COMMUNICATION focus the OS ducks/stops this focus-less
    // MediaPlayer — the exact "rings once then goes silent" bug. A foreground
    // service is running (the ntfy subscriber FGS), so the focus request is
    // grantable even on Android 14/15 where background apps cannot hold focus.
    requestRingFocus(am)
    // Respect the ringer: SILENT → nothing, VIBRATE → vibrate only, NORMAL →
    // both. DELIBERATE: this plays an ordinary MediaPlayer ring, so Do-Not-Disturb
    // / zen DOES silence it (unlike a bypassDnd notification channel). Acceptable
    // for now — the incoming call still surfaces visually via the full-screen
    // intent; a DND-breakthrough ring ("allow calls") is a
    // future enhancement, not a regression (the old v1 channel sound never played
    // on a fired FSI either).
    when (am.ringerMode) {
      AudioManager.RINGER_MODE_SILENT -> { /* no sound, no vibrate */ }
      AudioManager.RINGER_MODE_VIBRATE -> startVibration(appCtx)
      else -> { startVibration(appCtx); startRingtoneSound(appCtx) }
    }
  }

  private fun startWaitingTone() {
    try {
      val tone = ToneGenerator(AudioManager.STREAM_VOICE_CALL, WAITING_TONE_VOLUME)
      waitingTone = tone
      // The call-waiting pattern repeats until stopped.
      tone.startTone(ToneGenerator.TONE_SUP_CALL_WAITING)
    } catch (e: RuntimeException) {
      Log.w(TAG, "ring.waiting_tone_failed ${e.javaClass.simpleName}")
      waitingTone?.let { try { it.release() } catch (_: Exception) {} }
      waitingTone = null
    }
  }

  /** The ring's kind follows the audio mode from its start to its stop. */
  private fun followMode(am: AudioManager, forGeneration: Long) {
    removeModeListener()
    try {
      val listener = AudioManager.OnModeChangedListener { mode -> onModeChanged(forGeneration, mode) }
      am.addOnModeChangedListener({ ringHandler.post(it) }, listener)
      modeListener = listener
    } catch (e: Exception) {
      Log.w(TAG, "ring mode listener failed: ${e.javaClass.simpleName}")
    }
  }

  /** Another call's audio mode: the waiting tone. Ours, or none: the ringtone. */
  private fun kindFor(mode: Int): Kind =
    if (CallTelecom.isCallMode(mode) && !CallTelecom.ownCallAudio()) Kind.WAITING else Kind.FULL

  /**
   * A call of ours let the audio go: the mode is read again (a phone call that ended while ours
   * was being set up gives the ring back its ringtone).
   */
  fun recheck() {
    ringHandler.post {
      val mode = synchronized(this) { if (ringing) audioManager?.mode else null } ?: return@post
      onModeChanged(currentGeneration(), mode)
    }
  }

  @Synchronized
  private fun currentGeneration(): Long = generation

  @Synchronized
  private fun onModeChanged(forGeneration: Long, mode: Int) {
    if (!ringing || generation != forGeneration) return
    // Our own call sets the mode: the ring keeps the kind it has.
    if (CallTelecom.ownCallAudio()) return
    val next = kindFor(mode)
    if (next == kind) return
    val ctx = ringContext ?: return
    val am = audioManager ?: return
    silence()
    kind = next
    play(ctx, am)
  }

  private fun removeModeListener() {
    val listener = modeListener ?: return
    modeListener = null
    try { audioManager?.removeOnModeChangedListener(listener) } catch (_: Exception) {}
  }

  /** Every sound source of the ring, stopped; the ring itself (its owner, its timeout) stays. */
  private fun silence() {
    try { player?.stop() } catch (_: Exception) {}
    try { player?.release() } catch (_: Exception) {}
    player = null
    try { vibrator?.cancel() } catch (_: Exception) {}
    vibrator = null
    try { waitingTone?.stopTone() } catch (_: Exception) {}
    try { waitingTone?.release() } catch (_: Exception) {}
    waitingTone = null
    try {
      val req = focusRequest
      if (req != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioManager?.abandonAudioFocusRequest(req)
      }
    } catch (_: Exception) {}
    focusRequest = null
  }

  private fun requestRingFocus(am: AudioManager) {
    try {
      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
          .setAudioAttributes(attrs)
          .build()
        am.requestAudioFocus(req)
        focusRequest = req
      }
    } catch (e: Exception) {
      Log.w(TAG, "ring audio focus request failed: ${e.javaClass.simpleName}")
    }
  }

  private fun startRingtoneSound(ctx: Context) {
    try {
      val uri = RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_RINGTONE)
        ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE) ?: return
      val mp = MediaPlayer().apply {
        setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build(),
        )
        setDataSource(ctx, uri)
        isLooping = true
        setOnErrorListener { _, _, _ -> true }
        prepare()
        start()
      }
      player = mp
    } catch (e: Exception) {
      Log.w(TAG, "ringtone start failed: ${e.javaClass.simpleName}")
      try { player?.release() } catch (_: Exception) {}
      player = null
    }
  }

  private fun startVibration(ctx: Context) {
    try {
      val vib = getVibrator(ctx) ?: return
      val effect = VibrationEffect.createWaveform(VIBE_PATTERN, 0) // repeat from index 0
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        // Tag as a ringtone vibration so the OS treats it as a call ring (not a
        // low-priority notification haptic that gets dropped/coalesced).
        val attrs = VibrationAttributes.Builder()
          .setUsage(VibrationAttributes.USAGE_RINGTONE)
          .build()
        vib.vibrate(effect, attrs)
      } else {
        vib.vibrate(effect)
      }
      vibrator = vib
    } catch (e: Exception) {
      Log.w(TAG, "vibration start failed: ${e.javaClass.simpleName}")
    }
  }

  private fun getVibrator(ctx: Context): Vibrator? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
    } else {
      @Suppress("DEPRECATION") ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
    }

  /**
   * Ring for the call JS has seated and is showing. JS knows which call is on
   * screen, so it takes the ring even when one is already playing.
   */
  @Synchronized
  fun ringFor(ctx: Context, callId: String) {
    if (callId.isBlank()) {
      // A ring nobody owns is one no cancel can stop; JS always names the call.
      Log.w(TAG, "ringFor without a callId — not ringing")
      return
    }
    if (ringing) owner = callId else start(ctx, callId)
  }

  /** Stop the ring only if it is `callId`'s. */
  @Synchronized
  fun stopFor(callId: String) {
    if (ringing && owner == callId) stop()
  }

  /** The call ringing now, if any. */
  @Synchronized
  fun owner(): String? = owner

  /** Stop whatever rings; returns the call it was for. */
  @Synchronized
  fun stopAny(): String? {
    val was = owner
    stop()
    return was
  }

  /**
   * The self-timeout. A Runnable already taken off the main queue cannot be
   * removed, and would otherwise stop a ring started after the one it was set
   * for.
   */
  @Synchronized
  private fun stopIfStill(forGeneration: Long) {
    if (ringing && generation == forGeneration) stop()
  }

  @Synchronized
  fun stop() {
    ringing = false
    owner = null
    timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    timeoutRunnable = null
    removeModeListener()
    silence()
    kind = Kind.FULL
    ringContext = null
    audioManager = null
  }
}
