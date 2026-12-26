package expo.modules.anchatntfy

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.OutcomeReceiver
import android.os.SystemClock
import android.telecom.CallAttributes
import android.telecom.CallControl
import android.telecom.CallControlCallback
import android.telecom.CallEndpoint
import android.telecom.CallEventCallback
import android.telecom.CallException
import android.telecom.DisconnectCause
import android.telecom.PhoneAccount
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.util.Log
import java.util.concurrent.Executor
import java.util.function.Consumer

/**
 * The AnChat call told to the system's call stack, so that a phone call in progress is put on
 * hold while the AnChat call has the microphone, and a phone call that arrives during an AnChat
 * call is offered as a waiting call.
 *
 * The call is told when the user answers or places it, never while it rings. From then on the
 * system owns the call's audio, and this object owns everything that goes with it: the audio
 * route ([SystemCallRoute]), the CPU and screen holds ([SystemCallPower]), the ringback and the
 * ending tone ([SystemCallTones]). One session at a time. A phone call left on hold after ours
 * is only logged: the Phone app's own notification shows it, and nothing of ours is posted.
 *
 * What the system is told: that AnChat has a call, its direction, audio or video, its start and
 * end, the app's own label and one constant address. Never a name, a number, a user, a
 * conversation or a call id. The account is self-managed with no extras, so nothing is written
 * to the phone's call log. Logs carry kinds, outcomes, error codes, times, the audio mode and the
 * endpoint type, nothing else.
 *
 * Everything runs on one thread of its own: every entry posts to it, and the system's callbacks
 * use it as their executor, so a busy UI thread never delays a step of a call being answered.
 * Every call into the system is guarded, and every callback body too: an exception is logged by
 * the method's name and becomes the session's failure, never lost in an executor.
 *
 * The word a begin resolves with: "owned" (the system has the call: answered, dialing or
 * joined), "blocked" (another call was live at the begin and the system did not take ours, so
 * the app must not connect it), "failed" (no other call was live; the app runs the call on its
 * own audio). The bound for the word runs here, on this thread, never on a JavaScript timer.
 */
object CallTelecom {
  private const val TAG = "AnchatSystemCall"
  private const val ACCOUNT_ID = "anchat"
  private const val SCHEME = "anchat"
  private val ADDRESS: Uri = Uri.fromParts(SCHEME, "call", null)

  /** Over three times the slowest add and answer seen with no other call. */
  private const val BOUND_ALONE_MS = 3_000L

  /** The system gives each of its own steps 5 s when it must hold another call; one second more. */
  private const val BOUND_OTHER_CALL_MS = 6_000L

  /** When the audio mode is read after our call ended: a phone call still held reads "in call". */
  private const val HELD_CHECK_MS = 1_500L

  /** How long a new add waits for the last call's disconnect to be answered. */
  private const val OLD_CLOSE_WAIT_MS = 500L
  private const val DISCONNECT_RETRY_MS = 1_000L

  /**
   * The longest an ended call of ours can still hold the audio: its ending tone (4 s), then the
   * system's answer to the disconnect (it gives itself 5 s). After it the call no longer counts
   * as ours whatever was heard, so a phone call is never mistaken for it.
   */
  private const val ENDING_MAX_MS = 10_000L

  private val thread = HandlerThread("anchat-system-call").also { it.start() }
  private val handler = Handler(thread.looper)
  private val executor = Executor { handler.post(it) }

  /** A session is being set up or runs: the ring does not follow the audio mode meanwhile. */
  @Volatile private var live = false

  /** Ended calls of ours the system has not yet let go (the ending tone, the disconnect's answer). */
  @Volatile private var ending = 0

  /** The app's own audio runs a call of ours (InCallManager): the mode is then ours too. */
  @Volatile private var appAudio = false

  /** Told to JavaScript while it listens ("ended", "route", "mute", "held"). */
  @Volatile var listener: ((Map<String, Any>) -> Unit)? = null

  /** The app's activity in front, for the screen flag; set by the module. */
  @Volatile var activity: () -> Activity? = { null }

  private var session: Session? = null
  private var registered = false
  private var tones: SystemCallTones? = null

  /** A system call whose disconnect failed twice: disconnected again by the next begin or close. */
  private var lingering: CallControl? = null
  private var disconnectsInFlight = 0
  private var whenDisconnected: (() -> Unit)? = null

  private enum class Kind(val label: String) { ANSWERING("answering"), DIALING("dialing"), JOINING("joining") }

  private enum class Stage { ADDING, ANSWERING, DIALING, ACTIVE, CLOSED }

  private class Session(
    val token: Int,
    val kind: Kind,
    val video: Boolean,
    val otherCallLive: Boolean,
    val app: Context,
    val power: SystemCallPower,
    var resolve: ((Map<String, Any>) -> Unit)?,
  ) {
    val startedAt: Long = SystemClock.elapsedRealtime()
    var stage = Stage.ADDING
    var control: CallControl? = null
    var owned = false
    var endpoints: List<CallEndpoint> = emptyList()
    var endpointType: Int? = null
    lateinit var route: SystemCallRoute
    var ringbackWanted = false
    var systemMuted = false
    var systemMuteSeen = false
    var bound: Runnable? = null

    /** The system call this session's close disconnected: a late result for it is not disconnected twice. */
    var disconnected: CallControl? = null

    fun ms(): Long = SystemClock.elapsedRealtime() - startedAt
  }

  /** The device has the system's call stack (the app's floor, API 34, has the transactional API). */
  fun supported(ctx: Context): Boolean = ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_TELECOM)

  /** For the ring: our own call is being set up or runs on the system. */
  fun sessionLive(): Boolean = live

  /**
   * A call of ours holds the audio: told to the system and not yet let go by it (being set up,
   * running, or ending with its tone), or run by the app's own audio. The audio mode is then ours,
   * not another call's.
   */
  fun ownCallAudio(): Boolean = live || ending > 0 || appAudio

  /** Another call holds the audio (a phone call, another app's call) and none of ours does. */
  fun otherCallLive(ctx: Context): Boolean = !ownCallAudio() && isCallMode(audioMode(ctx))

  /**
   * The app's own audio starts (true) or ends (false) a call of ours. Set before the audio
   * starts, so the ring never takes the mode it sets for another call's.
   */
  fun appAudio(on: Boolean) {
    appAudio = on
    if (!on) CallRingtonePlayer.recheck()
  }

  /** The audio mode a call in progress puts the phone in. No permission needed to read it. */
  fun isCallMode(mode: Int): Boolean =
    mode == AudioManager.MODE_IN_CALL ||
      mode == AudioManager.MODE_IN_COMMUNICATION ||
      mode == AudioManager.MODE_CALL_SCREENING ||
      mode == AudioManager.MODE_CALL_REDIRECT ||
      mode == AudioManager.MODE_COMMUNICATION_REDIRECT

  /**
   * Tells the system about the call [token] names and resolves the word once. [otherCallLive] is
   * the reading the app took (the function of that name) and acts on: the same reading decides
   * the bound here and whether a refusal is "blocked" or "failed".
   */
  fun begin(
    ctx: Context,
    token: Int,
    kind: String,
    video: Boolean,
    speaker: Boolean,
    otherCallLive: Boolean,
    resolve: (Map<String, Any>) -> Unit,
  ) {
    val app = ctx.applicationContext
    val k = Kind.entries.firstOrNull { it.label == kind }
    if (k == null || !supported(app)) {
      resolve(word(if (otherCallLive) "blocked" else "failed", if (k == null) "kind" else "unsupported", 0L))
      return
    }
    live = true
    handler.post {
      try {
        beginHere(app, token, k, video, speaker, otherCallLive, resolve)
      } catch (t: Throwable) {
        Log.w(TAG, "begin threw_${t.javaClass.simpleName}")
        val s = session
        if (s != null && s.token == token) {
          fail(s, "threw_${t.javaClass.simpleName}", null)
        } else {
          // Thrown before this call's session existed: its word is the refusal all the same.
          if (s == null) live = false
          resolve(word(if (otherCallLive) "blocked" else "failed", "threw_${t.javaClass.simpleName}", 0L))
        }
      }
    }
  }

  /** A placed call was answered by the other side: dialing becomes active. Resolves whether it did. */
  fun active(token: Int, done: (Boolean) -> Unit) {
    handler.post {
      val s = session
      if (s == null || s.token != token) {
        done(false)
        return@post
      }
      if (s.stage == Stage.ACTIVE) {
        done(true)
        return@post
      }
      val cc = s.control
      if (cc == null || s.stage != Stage.DIALING) {
        done(false)
        return@post
      }
      val threw = guard("setActive") {
        cc.setActive(executor, receiver("setActive") { error ->
          if (stale(s)) {
            done(false)
          } else if (error == null) {
            s.stage = Stage.ACTIVE
            syncRingback(s)
            s.route.settle()
            done(true)
          } else {
            Log.w(TAG, "set_active_refused code=${error.code}")
            done(false)
          }
        })
      }
      if (threw != null) done(false)
    }
  }

  /** The app's speaker button: the loudspeaker, or the best private endpoint. */
  fun speaker(token: Int, on: Boolean) {
    handler.post { current(token)?.route?.want(on) }
  }

  /** The app wants the placed call's ringback (it sounds only while the call is dialing). */
  fun ringback(token: Int, on: Boolean) {
    handler.post {
      val s = current(token) ?: return@post
      s.ringbackWanted = on
      syncRingback(s)
    }
  }

  /**
   * The app's microphone was unmuted: a mute the system set on the call (a car, a watch) is
   * cleared too. The app never sets the system's mute itself.
   */
  fun unmute(token: Int) {
    handler.post {
      val s = current(token) ?: return@post
      if (!s.systemMuted) return@post
      val cc = s.control ?: return@post
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
        guard("requestMuteState") {
          cc.requestMuteState(false, executor, receiver("requestMuteState") { error ->
            if (error != null) Log.w(TAG, "mute_refused code=${error.code}")
          })
        }
      } else {
        guard("setMicrophoneMute") { s.app.getSystemService(AudioManager::class.java)?.isMicrophoneMute = false }
      }
    }
  }

  /**
   * The app ended the call [token] names. [cause] is "local" or "remote"; [tone] "busy" or
   * "ended" plays the ending tone before the disconnect, "none" plays nothing.
   */
  fun end(token: Int, cause: String, tone: String) {
    handler.post {
      val s = session ?: return@post
      if (s.token != token) return@post
      close(
        s,
        why = "end_$cause",
        cause = if (cause == "remote") DisconnectCause.REMOTE else DisconnectCause.LOCAL,
        tone = tone == "busy" || tone == "ended",
        own = true,
        disconnect = true,
      )
    }
  }

  /** Ends whatever session lives (the module going, the app swiped away with no JavaScript, an idle reset). */
  fun closeAny(why: String) {
    handler.post {
      session?.let { close(it, why, DisconnectCause.LOCAL, tone = false, own = true, disconnect = true) }
      disconnectLingering()
    }
  }

  // ---------------------------------------------------------------------------------------------

  private fun beginHere(
    app: Context,
    token: Int,
    kind: Kind,
    video: Boolean,
    speaker: Boolean,
    otherCallLive: Boolean,
    resolve: (Map<String, Any>) -> Unit,
  ) {
    val tones = tones(app)
    // The last call's ending tone is cut short.
    tones.cutTerminal()
    session?.let { close(it, "begin_while_live", DisconnectCause.LOCAL, tone = false, own = true, disconnect = true) }
    disconnectLingering()

    val s = Session(token, kind, video, otherCallLive, app, SystemCallPower(app) { activity() }, resolve)
    session = s
    live = true
    s.route = SystemCallRoute(
      speaker = speaker,
      now = { SystemClock.elapsedRealtime() },
      request = { type -> requestEndpoint(s, type) },
      report = { type -> settledRoute(s, type) },
    )
    s.power.holdCpu()
    s.power.keepScreenOn(true)
    Log.i(TAG, "begin kind=${kind.label} video=$video other_call=$otherCallLive ${audioLine(s)}")
    val bound = Runnable { if (s.resolve != null) fail(s, "bound", null) }
    s.bound = bound
    handler.postDelayed(bound, if (otherCallLive) BOUND_OTHER_CALL_MS else BOUND_ALONE_MS)

    if (disconnectsInFlight > 0) {
      // The last call's disconnect is answered first, or OLD_CLOSE_WAIT_MS passes.
      var started = false
      val go = {
        if (!started) {
          started = true
          whenDisconnected = null
          add(s)
        }
      }
      whenDisconnected = go
      handler.postDelayed(go, OLD_CLOSE_WAIT_MS)
    } else {
      add(s)
    }
  }

  private fun add(s: Session) {
    if (stale(s)) return
    val app = s.app
    val telecom = app.getSystemService(TelecomManager::class.java)
    if (telecom == null) {
      fail(s, "no_telecom", null)
      return
    }
    guard("registerPhoneAccount") { register(app, telecom) }?.let {
      fail(s, it, null)
      return
    }
    val threw = guard("addCall") {
      val attributes = CallAttributes.Builder(
        handle(app),
        if (s.kind == Kind.ANSWERING) CallAttributes.DIRECTION_INCOMING else CallAttributes.DIRECTION_OUTGOING,
        label(app),
        ADDRESS,
      )
        .setCallType(callType(s))
        // Not SUPPORTS_SET_INACTIVE: the system never holds an AnChat call, it ends it. The
        // video capability is a call attribute from API 35; below it the account carries it.
        .setCallCapabilities(
          if (s.video && Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            CallAttributes.SUPPORTS_VIDEO_CALLING
          } else {
            0
          },
        )
        .build()
      telecom.addCall(attributes, executor, Added(s), Requests(s), Events(s))
    }
    if (threw != null) {
      fail(s, threw, null)
      return
    }
    if (s.kind == Kind.DIALING) tones(app).prepareRingback()
  }

  /** The add's result. */
  private class Added(private val s: Session) : OutcomeReceiver<CallControl, CallException> {
    override fun onResult(cc: CallControl) {
      safely("add_result") {
        if (stale(s)) {
          // An answered call is held at its answer, a placed one at its add.
          late(s, cc, "add", mayHaveHeld = s.kind != Kind.ANSWERING)
          return@safely
        }
        s.control = cc
        s.stage = if (s.kind == Kind.ANSWERING) Stage.ANSWERING else Stage.DIALING
        requestVideoState(s, cc)
        s.route.settle()
        when (s.kind) {
          Kind.ANSWERING -> guard("answer") {
            cc.answer(callType(s), executor, receiver("answer") { error -> afterActive(s, cc, error) })
          }?.let { fail(s, it, null) }
          Kind.DIALING -> owned(s)
          Kind.JOINING -> guard("setActive") {
            cc.setActive(executor, receiver("setActive") { error -> afterActive(s, cc, error) })
          }?.let { fail(s, it, null) }
        }
      }
    }

    override fun onError(error: CallException) {
      safely("add_error") {
        if (!stale(s)) fail(s, whyOf(error.code), error.code)
      }
    }
  }

  /** The answer's (or a joined call's setActive) result. */
  private fun afterActive(s: Session, cc: CallControl, error: CallException?) {
    if (stale(s)) {
      if (error == null) late(s, cc, "active", mayHaveHeld = true)
      return
    }
    if (error != null) {
      fail(s, whyOf(error.code), error.code)
      return
    }
    s.stage = Stage.ACTIVE
    requestVideoState(s, cc)
    owned(s)
    s.route.settle()
  }

  private fun owned(s: Session) {
    s.owned = true
    settleWord(s, "owned", "ok", null)
    syncRingback(s)
  }

  /** The system did not take the call: the word, then the session closes and hands its holds back. */
  private fun fail(s: Session, why: String, code: Int?) {
    settleWord(s, if (s.otherCallLive) "blocked" else "failed", why, code)
    close(s, "not_taken", DisconnectCause.LOCAL, tone = false, own = true, disconnect = true)
  }

  private fun settleWord(s: Session, outcome: String, why: String, code: Int?) {
    val resolve = s.resolve ?: return
    s.resolve = null
    s.bound?.let { handler.removeCallbacks(it) }
    Log.i(
      TAG,
      "word kind=${s.kind.label} outcome=$outcome why=$why code=${code ?: "-"} ms=${s.ms()} " +
        "other_call=${s.otherCallLive} ${audioLine(s)}",
    )
    resolve(word(outcome, why, s.ms()))
  }

  /**
   * The one function that ends a session. The holds go (the CPU after the ending tone, when one
   * plays), the ringback stops, a word still pending resolves, and the system call is
   * disconnected unless the system ended it itself. A close of our own of a call the system had
   * checks, a moment later, for a phone call left on hold.
   */
  private fun close(s: Session, why: String, cause: Int, tone: Boolean, own: Boolean, disconnect: Boolean) {
    if (s.stage == Stage.CLOSED) return
    s.stage = Stage.CLOSED
    if (session === s) {
      session = null
      live = false
    }
    s.bound?.let { handler.removeCallbacks(it) }
    settleWord(s, if (s.otherCallLive) "blocked" else "failed", "ended", null)
    tones(s.app).releaseRingback()
    s.power.ear(false)
    s.power.keepScreenOn(false)
    val cc = s.control
    s.control = null
    if (cc != null && disconnect) s.disconnected = cc
    // A call the system took still holds the audio until the system has let it go: not another
    // call's, and not a mode for the ring to follow. One it never took holds nothing of ours, and
    // must not hide a phone call that is live.
    val over = if (cc != null && disconnect && s.owned) endingStarted() else null
    if (over == null) CallRingtonePlayer.recheck()
    val finish = {
      if (cc != null && disconnect) disconnect(cc, why, cause, retry = true, answered = over)
      s.power.releaseCpu()
      // Read once our call is gone (after its ending tone): while it lasts, the audio mode is ours.
      if (own && s.owned) afterOwnClose(s)
    }
    Log.i(TAG, "close why=$why owned=${s.owned} own=$own ms=${s.ms()} ${audioLine(s)}")
    if (tone && cc != null && s.owned) tones(s.app).playTerminal(finish) else finish()
  }

  /** A result that came after the session closed or its bound passed: its call is ended at once. */
  private fun late(s: Session, cc: CallControl, step: String, mayHaveHeld: Boolean) {
    Log.w(TAG, "late_result step=$step ms=${s.ms()}")
    if (cc !== s.disconnected) disconnect(cc, "late_$step", DisconnectCause.LOCAL, retry = true)
    // A phone call the system held for it is still held: it is logged.
    if (mayHaveHeld && s.otherCallLive) afterOwnClose(s)
  }

  /**
   * A moment after our own close of a call the system had: a microphone mute a car or a watch
   * set on it is cleared (every such call), and a phone call still on hold under it is logged
   * (only a call that began with another call live can have one).
   */
  private fun afterOwnClose(s: Session) {
    handler.postDelayed({
      safely("after_close") {
        // A new call of ours begun meanwhile reads the audio its own way.
        if (session != null) return@safely
        val am = s.app.getSystemService(AudioManager::class.java) ?: return@safely
        if (s.systemMuteSeen && am.isMicrophoneMute) {
          am.isMicrophoneMute = false
          Log.i(TAG, "mic_mute_cleared")
        }
        // Logged for diagnosis only: no notice is posted (the Phone app's own shows the call).
        if (s.otherCallLive && am.mode == AudioManager.MODE_IN_CALL) {
          Log.i(TAG, "held_after mode=in_call")
          tell("held", s.token)
        }
      }
    }, HELD_CHECK_MS)
  }

  /** The system ended our call (a phone call answered or resumed over it, a headset's hang-up). */
  private fun systemEnded(s: Session, why: String, disconnect: Boolean) {
    val wasOwned = s.owned
    close(s, why, DisconnectCause.LOCAL, tone = false, own = false, disconnect = disconnect)
    // A call the system never took was not running: its word said so already.
    if (wasOwned) tell("ended", s.token)
  }

  /** One ended call of ours holds the audio until the returned function runs (once), or ENDING_MAX_MS. */
  private fun endingStarted(): () -> Unit {
    ending++
    var over = false
    val end = {
      if (!over) {
        over = true
        ending--
        if (ending == 0) CallRingtonePlayer.recheck()
      }
    }
    handler.postDelayed({ end() }, ENDING_MAX_MS)
    return end
  }

  private fun disconnect(
    cc: CallControl,
    why: String,
    cause: Int,
    retry: Boolean,
    answered: (() -> Unit)? = null,
  ) {
    disconnectsInFlight++
    var heard = false
    val done = {
      if (!heard) {
        heard = true
        disconnectsInFlight--
        answered?.invoke()
        if (disconnectsInFlight == 0) whenDisconnected?.invoke()
      }
    }
    val failed = {
      done()
      if (retry) {
        handler.postDelayed({ disconnect(cc, "${why}_retry", cause, retry = false) }, DISCONNECT_RETRY_MS)
      } else {
        lingering = cc
      }
    }
    val threw = guard("disconnect") {
      cc.disconnect(DisconnectCause(cause), executor, receiver("disconnect") { error ->
        if (error == null || error.code == CallException.CODE_CALL_IS_NOT_BEING_TRACKED) {
          // Not tracked: the system has already let it go.
          done()
        } else {
          Log.w(TAG, "disconnect_refused why=$why code=${error.code}")
          failed()
        }
      })
    }
    if (threw != null) failed()
  }

  private fun disconnectLingering() {
    val cc = lingering ?: return
    lingering = null
    disconnect(cc, "lingering", DisconnectCause.LOCAL, retry = false)
  }

  private fun requestVideoState(s: Session, cc: CallControl) {
    // The system reads the answer's call type as a video state on some builds, and moves a voice
    // call to the loudspeaker; this request is translated correctly (API 35+).
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return
    guard("requestVideoState") {
      cc.requestVideoState(callType(s), executor, receiver("requestVideoState") { error ->
        if (error != null) Log.w(TAG, "video_state_refused code=${error.code}")
      })
    }
  }

  private fun requestEndpoint(s: Session, type: Int) {
    val cc = s.control
    val endpoint = s.endpoints.firstOrNull { it.endpointType == type }
    if (cc == null || endpoint == null) {
      s.route.onRefused(type)
      return
    }
    val threw = guard("requestCallEndpointChange") {
      cc.requestCallEndpointChange(endpoint, executor, receiver("requestCallEndpointChange") { error ->
        if (error != null && !stale(s)) {
          Log.w(TAG, "route_refused to=${typeName(type)} code=${error.code}")
          s.route.onRefused(type)
        }
      })
    }
    if (threw != null) s.route.onRefused(type)
  }

  private fun settledRoute(s: Session, type: Int) {
    Log.i(TAG, "route ${typeName(type)}")
    s.power.ear(type == CallEndpoint.TYPE_EARPIECE)
    tell("route", s.token, "route" to SystemCallRoute.routeName(type))
  }

  private fun syncRingback(s: Session) {
    tones(s.app).ringback(s.ringbackWanted && s.stage == Stage.DIALING && !stale(s))
  }

  /** The system's requests on our call: each answered at once. */
  private class Requests(private val s: Session) : CallControlCallback {
    override fun onSetActive(wasCompleted: Consumer<Boolean>) {
      safely("on_set_active") { wasCompleted.accept(true) }
    }

    /** The system wants ours out of the way: an AnChat call is never held, it ends. */
    override fun onSetInactive(wasCompleted: Consumer<Boolean>) {
      safely("on_set_inactive") {
        wasCompleted.accept(true)
        if (!stale(s)) {
          Log.i(TAG, "system_set_inactive ${audioLine(s)}")
          systemEnded(s, "system_inactive", disconnect = true)
        }
      }
    }

    override fun onAnswer(videoState: Int, wasCompleted: Consumer<Boolean>) {
      safely("on_answer") { wasCompleted.accept(true) }
    }

    override fun onDisconnect(disconnectCause: DisconnectCause, wasCompleted: Consumer<Boolean>) {
      safely("on_disconnect") {
        wasCompleted.accept(true)
        if (!stale(s)) {
          Log.i(TAG, "system_disconnect cause=${disconnectCause.code} ${audioLine(s)}")
          systemEnded(s, "system", disconnect = false)
        }
      }
    }

    override fun onCallStreamingStarted(wasCompleted: Consumer<Boolean>) {
      safely("on_streaming") { wasCompleted.accept(true) }
    }
  }

  /** Where the audio goes, and the mute the system's surfaces (a car, a watch) set. */
  private class Events(private val s: Session) : CallEventCallback {
    override fun onCallEndpointChanged(newCallEndpoint: CallEndpoint) {
      safely("on_endpoint") {
        if (stale(s)) return@safely
        s.endpointType = newCallEndpoint.endpointType
        s.route.onEndpoint(newCallEndpoint.endpointType)
      }
    }

    override fun onAvailableCallEndpointsChanged(availableEndpoints: List<CallEndpoint>) {
      safely("on_endpoints") {
        if (stale(s)) return@safely
        s.endpoints = availableEndpoints
        s.route.onAvailable(availableEndpoints.map { it.endpointType })
      }
    }

    override fun onMuteStateChanged(isMuted: Boolean) {
      safely("on_mute") {
        // A system call starts unmuted: only a change is the user's act on a car or a watch.
        if (stale(s) || isMuted == s.systemMuted) return@safely
        s.systemMuted = isMuted
        if (isMuted) s.systemMuteSeen = true
        Log.i(TAG, "system_mute muted=$isMuted")
        tell("mute", s.token, "muted" to isMuted)
      }
    }

    override fun onVideoStateChanged(videoState: Int) {
      safely("on_video_state") { Log.i(TAG, "video_state type=$videoState") }
    }

    override fun onCallStreamingFailed(reason: Int) {
      safely("on_streaming_failed") { Log.i(TAG, "streaming_failed reason=$reason") }
    }

    override fun onEvent(event: String, extras: Bundle) {
      // A call event's extras are the sender's: never read.
      safely("on_event") { Log.i(TAG, "event") }
    }
  }

  // ---------------------------------------------------------------------------------------------

  private fun current(token: Int): Session? = session?.takeIf { it.token == token }

  private fun stale(s: Session): Boolean = s.stage == Stage.CLOSED || session !== s

  private fun callType(s: Session): Int = if (s.video) CallAttributes.VIDEO_CALL else CallAttributes.AUDIO_CALL

  private fun tones(app: Context): SystemCallTones =
    tones ?: SystemCallTones(app, handler).also { tones = it }

  private fun register(app: Context, telecom: TelecomManager) {
    if (registered) return
    val account = PhoneAccount.builder(handle(app), label(app))
      .setCapabilities(
        PhoneAccount.CAPABILITY_SELF_MANAGED or
          PhoneAccount.CAPABILITY_SUPPORTS_TRANSACTIONAL_OPERATIONS or
          PhoneAccount.CAPABILITY_VIDEO_CALLING or
          PhoneAccount.CAPABILITY_SUPPORTS_VIDEO_CALLING,
      )
      .setAddress(ADDRESS)
      .setSupportedUriSchemes(listOf(SCHEME))
      // No extras: never the call-log extra, and the default that lets a headset carry the call stays.
      .build()
    telecom.registerPhoneAccount(account)
    registered = true
  }

  private fun handle(app: Context) = PhoneAccountHandle(ComponentName(app, CallTelecom::class.java), ACCOUNT_ID)

  private fun label(app: Context): String = app.applicationInfo.loadLabel(app.packageManager).toString()

  private fun word(outcome: String, why: String, ms: Long): Map<String, Any> =
    mapOf("outcome" to outcome, "why" to why, "ms" to ms.toDouble())

  private fun whyOf(code: Int): String = when (code) {
    CallException.CODE_CANNOT_HOLD_CURRENT_ACTIVE_CALL -> "cannot_hold"
    CallException.CODE_CALL_CANNOT_BE_SET_TO_ACTIVE -> "cannot_be_active"
    CallException.CODE_CALL_NOT_PERMITTED_AT_PRESENT_TIME -> "not_permitted"
    CallException.CODE_OPERATION_TIMED_OUT -> "system_timeout"
    CallException.CODE_CALL_IS_NOT_BEING_TRACKED -> "not_tracked"
    else -> "error"
  }

  private fun tell(type: String, token: Int, vararg extra: Pair<String, Any>) {
    val l = listener
    if (l == null) {
      Log.w(TAG, "event $type: no JS listener")
      return
    }
    try {
      l(mapOf("type" to type, "token" to token, *extra))
    } catch (t: Throwable) {
      Log.w(TAG, "event $type threw_${t.javaClass.simpleName}")
    }
  }

  /** Runs one call into the system; the exception's name when it threw, logged with the method. */
  private inline fun guard(method: String, block: () -> Unit): String? =
    try {
      block()
      null
    } catch (t: Throwable) {
      val why = "threw_${t.javaClass.simpleName}"
      Log.w(TAG, "$method $why")
      why
    }

  /** A callback body: nothing it throws is lost in the executor. */
  private inline fun safely(where: String, block: () -> Unit) {
    try {
      block()
    } catch (t: Throwable) {
      Log.w(TAG, "$where threw_${t.javaClass.simpleName}")
    }
  }

  private fun receiver(method: String, then: (CallException?) -> Unit) =
    object : OutcomeReceiver<Void, CallException> {
      override fun onResult(result: Void?) {
        safely(method) { then(null) }
      }

      override fun onError(error: CallException) {
        safely(method) { then(error) }
      }
    }

  private fun audioMode(ctx: Context): Int = ctx.getSystemService(AudioManager::class.java)?.mode ?: AudioManager.MODE_NORMAL

  private fun audioLine(s: Session): String =
    "mode=${modeName(audioMode(s.app))} endpoint=${s.endpointType?.let { typeName(it) } ?: "none"}"

  private fun typeName(type: Int): String = when (type) {
    CallEndpoint.TYPE_EARPIECE -> "earpiece"
    CallEndpoint.TYPE_SPEAKER -> "speaker"
    CallEndpoint.TYPE_BLUETOOTH -> "bluetooth"
    CallEndpoint.TYPE_WIRED_HEADSET -> "wired"
    CallEndpoint.TYPE_STREAMING -> "streaming"
    else -> "unknown"
  }

  private fun modeName(mode: Int): String = when (mode) {
    AudioManager.MODE_NORMAL -> "normal"
    AudioManager.MODE_RINGTONE -> "ringtone"
    AudioManager.MODE_IN_CALL -> "in_call"
    AudioManager.MODE_IN_COMMUNICATION -> "in_communication"
    AudioManager.MODE_CALL_SCREENING -> "call_screening"
    AudioManager.MODE_CALL_REDIRECT -> "call_redirect"
    AudioManager.MODE_COMMUNICATION_REDIRECT -> "communication_redirect"
    else -> "other"
  }
}
