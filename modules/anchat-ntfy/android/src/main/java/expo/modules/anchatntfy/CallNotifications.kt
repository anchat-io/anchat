package expo.modules.anchatntfy

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import expo.modules.anchatnotify.LogTag
import expo.modules.anchatnotify.PushTagStore
import expo.modules.anchatnotify.RingSeal
import expo.modules.anchatnotify.RingTrace
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Incoming-call branch of the ntfy receive path.
 *
 * The server's call-push-handler sends a content-free wake (ids only: callId,
 * callerUserId, recipientUserId) as a JSON envelope in the ntfy message BODY (the
 * gateway's X-Data header never reaches the subscriber stream — orama bug).
 * [WakeComposer] routes a call wake here instead of composing it as a message:
 *
 *   call.invite → full-screen-intent CATEGORY_CALL notification (CallStyle on
 *                 31+) with Accept/Decline, keyed on callId, OR a live event
 *                 to JS when the app is foreground (the in-app incoming modal
 *                 owns the ring there — same dedup posture as iOS, where the
 *                 VoIP push and the WS invite reconcile by callId).
 *   call.ended / call.missed
 *               → cancel the notification (id = callId) + mark the callId
 *                 cancelled so a late/replayed invite cannot re-ring.
 *   call.answered → another device of the account answered: stop ringing here.
 *
 * Accept / tap / full-screen fire a transparent trampoline activity
 * (CallActionActivity) that persists the action+payload for JS, dispatches a
 * live event when JS is alive, and launches MainActivity — the existing WS
 * reconcile + deferred-answer machinery takes over from there. Decline is a
 * broadcast (CallActionReceiver): notification trampoline restrictions (API
 * 31+) only block activity starts, and decline needs no UI.
 */
object CallNotifications {
  private const val TAG = "AnchatNtfyCall"

  const val CALLS_CHANNEL_ID = "anchat_ntfy_calls_v2"
  // Pre-v2 channel — it carried a system-ringtone sound. Deleted on (re)creation
  // so the stale, sound-bearing "Incoming calls" entry doesn't linger in the
  // system Settings on upgrade (mirror of NtfyForegroundService's v2 cleanup).
  private const val CALLS_CHANNEL_ID_LEGACY = "anchat_ntfy_calls_v1"

  const val EXTRA_ACTION = "anchat_call_action"
  const val EXTRA_PAYLOAD = "anchat_call_payload"
  const val EXTRA_CALL_ID = "anchat_call_id"

  const val ACTION_OPEN = "open"
  const val ACTION_ACCEPT = "accept"
  const val ACTION_DECLINE = "decline"

  // Mirrors the client-side STALE_INVITE_MS (src/calling/managers/constants.ts).
  // The envelope `timestamp` is server wall-clock ms stamped at dispatch.
  // Also the window an unsettled call launch holds the App Lock and its keyguard grant for
  // ([CallLaunch]).
  const val STALE_INVITE_MS = 60_000L
  // How far ahead of the server's send a ring's start may be stamped (the iPhone's
  // `ringFutureBoundMs`).
  private const val RING_FUTURE_BOUND_MS = 60_000L

  /**
   * Why a ring must not ring, or null when it may: ONE rule on both platforms
   * (the iPhone's `AppDelegate.ringStaleness`, same names). The seal's start against the server's
   * second the wake was sent at (`ts`), with a bound into the future, and this phone's clock as a
   * bound on how old the push is (`ring.clock_skew`: the server says fresh, the phone says not).
   */
  fun ringStaleness(startedAtMs: Long, sentS: Long?, nowMs: Long): String? {
    if (sentS == null) return "ring.stale_no_server_second"
    val sentMs = sentS * 1000
    val ageMs = sentMs - startedAtMs
    if (ageMs > STALE_INVITE_MS) return "ring.stale"
    if (ageMs < -RING_FUTURE_BOUND_MS) return "ring.stale_future"
    if (nowMs - sentMs > STALE_INVITE_MS) return "ring.clock_skew"
    return null
  }

  private const val GENERIC_CALLER = "Someone"
  // The caller a ring shows with "Show in notifications: Nothing": the app, never a name.
  private const val HIDDEN_CALLER = "AnChat"
  private const val CALL_KIND_MESH = "mesh"

  // Ghost-ring backstop: if the cancel push is lost (stream reconnecting), the
  // ringing notification self-dismisses after the ring window + slack.
  private const val NOTIFICATION_TIMEOUT_MS = 60_000L

  // The call envelope's types, as JS reads them on the bus and hands them back
  // ([presentIncoming]). No server wake carries them: a ring push
  // (`ring`, `ring.end`) is opened here ([handleRingWake]) and becomes one of
  // these, built from the opened seal.
  const val EVENT_INVITE = "call.invite"
  const val EVENT_GROUP_INVITE = "group_call.invite"
  const val EVENT_ENDED = "call.ended"
  const val EVENT_ANSWERED = "call.answered"
  const val EVENT_MISSED = "call.missed"

  private val CALL_EVENT_TYPES = setOf(
    EVENT_INVITE,
    EVENT_GROUP_INVITE,
    EVENT_ENDED,
    EVENT_ANSWERED,
    EVENT_MISSED,
  )

  // A ring that could not be opened because the phone has not been unlocked since
  // it started (direct boot: the directory and the tag table are credential-
  // encrypted): the full-screen call is posted with no name and these words.
  private const val LOCKED_TITLE = "Incoming call"
  private const val LOCKED_TEXT = "Unlock to see who is calling"
  const val RING_STATE_OPENED = "opened"
  const val RING_STATE_LOCKED = "unopened_locked"

  // The pending action's record (`call-action`, [PhoneRecords]): sealed, and gone with its window.
  private const val KEY_PENDING_ACTION = "action"
  private const val KEY_PENDING_PAYLOAD = "payload"
  private const val KEY_PENDING_AT = "at"
  const val PENDING_TTL_MS = 120_000L

  // Recently-cancelled callIds (mirror of CallManager.markCallIdCancelled):
  // a call.ended that arrives before/without its invite must suppress a
  // late-delivered invite for the same call. In-memory is enough — a fresh
  // stream connect has no replay (no since= param), so ordering only breaks
  // within one live stream, which this covers.
  private const val CANCELLED_TTL_MS = 90_000L
  private val cancelledCallIds = ConcurrentHashMap<String, Long>()

  // A GROUP call keeps its id across re-invitations: A adds D, D
  // declines, A adds D again — the same callId rings a second time. The cancel
  // of the first ring (its call.ended) must not suppress the second, while a
  // redelivered copy of the first is still suppressed. A group ring is told
  // apart by its `timestamp` (the invitation's `invited_at`, ms): the newest
  // group ring this process was handed, per call, and the ring a cancel ended.
  private val groupRingTs = ConcurrentHashMap<String, Long>()
  private val cancelledRingTs = ConcurrentHashMap<String, Long>()

  // The caller of each ring this phone was handed (opened rings only), by call id, is kept in
  // [RingMemory] (persisted for the ring window): a `ring.end` ends a ring only
  // when its seal names the same call AND the same caller, or is the account's own (another
  // device of it took the call) — the JS rule of `endRingFromPush`. A contact that knows another contact's call id cannot end that ring with a seal of
  // its own.


  /**
   * Returns the parsed envelope when [body] is a call event, else null. Two
   * senders produce one: the server's content-free wake (`kind:"wake"`, ids only:
   * callId, callerUserId, recipientUserId; [WakeComposer] has already checked its
   * kind), and the app's own JS handing over an invite it seated from the live
   * signaling channel, which carries the caller's name ([presentIncoming]).
   *
   * SECURITY: the ntfy body is unauthenticated input — TOPIC SECRECY is the
   * authenticity story (the topic is a 128-bit random per-device secret, see
   * useOramaPushRegistration.getOrCreateNtfyTopic). Someone holding the topic
   * could forge a ring; the damage is bounded to a phantom notification —
   * accepting routes through the WS-reconciled call machinery, which a forged
   * invite cannot complete.
   */
  fun parseCallEnvelope(body: String): JSONObject? {
    if (!body.startsWith("{")) return null
    return try {
      val obj = JSONObject(body)
      val type = obj.optString("type")
      val callId = obj.optString("callId")
      if (type in CALL_EVENT_TYPES && callId.isNotBlank()) obj else null
    } catch (_: Exception) {
      null
    }
  }

  /** Routes a parsed call envelope. Returns after handling — never throws. */
  fun handleCallEvent(ctx: Context, envelope: JSONObject, rawBody: String) {
    try {
      val type = envelope.optString("type")
      val callId = envelope.optString("callId")
      when (type) {
        EVENT_ENDED, EVENT_MISSED -> {
          markCancelled(callId)
          cancel(ctx, callId)
          // This ring's launch and grant only: a late end for another call never drops the
          // ringing one's.
          KeyguardCallGrant.clear(callId, "ring_ended")
          clearPendingIfMatches(ctx, callId)
          // Best-effort live event so a running JS can drive manager.endCall
          // for an already-seated call (notification cancel alone does not
          // stop the in-app ring). JS names the end "call.ended" whichever way
          // the server said it (cancel, missed).
          CallEventBus.dispatch("call.ended", rawBody)
          Log.i(TAG, "$type handled call=${LogTag.of(ctx, callId)}")
        }
        EVENT_ANSWERED -> {
          // Another device of this account answered. Stop ringing
          // for it here — a no-op on the device that answered, whose ring and
          // notification its own accept already took down. Marked cancelled so
          // a redelivered invite (the stream is at-least-once) cannot ring for
          // it again on a device with no JS to refuse it; the invite path is the
          // only reader, and the device that answered has no invite left to
          // take. JS decides what this means for a call it has seated.
          markCancelled(callId)
          cancel(ctx, callId)
          KeyguardCallGrant.clear(callId, "answered_elsewhere")
          clearPendingIfMatches(ctx, callId)
          CallEventBus.dispatch("call.answered", rawBody)
          Log.i(TAG, "call.answered handled call=${LogTag.of(ctx, callId)}")
        }
        // A group call ring rides the same path: JS tells it apart by callKind.
        EVENT_INVITE, EVENT_GROUP_INVITE ->
          handleInvite(ctx, envelope, rawBody, callId)
      }
    } catch (e: Exception) {
      // Never kill the stream loop over one bad event — log loudly.
      Log.w(TAG, "handleCallEvent failed: ${e.javaClass.simpleName}")
    }
  }

  /**
   * A ring push: `{kind, v, type: "ring" | "ring.end", t, r}`, on the
   * device's own topic. The wake names no account and no call: the tag `t` names the account
   * on this phone ([PushTagStore]), and `r` is the call, sealed for this device under a ring
   * key the account handed the caller ([RingSeal], keys and mailbox from the account's
   * directory). Opened, it becomes the call envelope the rest of this object and JS read,
   * with the opened fields in the names they always had, plus `r`, `t` and `ringState`:
   *
   *  - `ring` (phase start) → the full-screen call, named from the directory;
   *  - `ring.end` (phase end: the caller cancelled, or another device took it) → its
   *    notification and ring go, and a late ring of the call is suppressed;
   *  - the phone not unlocked since boot (direct boot: the tag table and the directory are
   *    credential-encrypted) → a `ring` posts "Incoming call" with no name under the
   *    ring's locked id ([RingSeal.lockedCallId]), `ring.unopened_locked`; JS, after the
   *    unlock, pulls the mailbox and finds the call by its `r`;
   *  - anything else that does not open (an unknown tag, no key opens it, a seal naming a
   *    caller its key was not made for) → `ring.unopened`, nothing posted.
   *
   * Never throws; nothing it logs names an account, a caller or a call.
   *
   * What a ring (phase start) came to is also traced ([RingTrace], names only) for the app to log
   * at its next start or foreground: a ring dropped here looks to the app like a push that
   * never came.
   */
  fun handleRingWake(ctx: Context, logTag: String, wake: JSONObject) {
    try {
      handleRing(ctx, logTag, wake)
    } catch (e: Exception) {
      Log.w(logTag, "ring.unopened: ${e.javaClass.simpleName}")
      if (wake.optString("type") == WakeComposer.TYPE_RING) RingTrace.append(ctx, "ring.unopened", "error")
    }
  }

  private fun handleRing(ctx: Context, logTag: String, wake: JSONObject) {
    val type = wake.optString("type")
    val start = type == WakeComposer.TYPE_RING
    // A ring's outcome, traced; a ring's end is no ring and is not.
    fun trace(outcome: String, reason: String?) {
      if (start) RingTrace.append(ctx, outcome, reason)
    }
    val rText = wake.optString("r")
    val tag = wake.optString(WakeDispatch.KEY_TAG)
    val r = try {
      android.util.Base64.decode(rText, android.util.Base64.NO_WRAP)
    } catch (_: IllegalArgumentException) {
      null
    }
    if (r == null || r.size != RingSeal.SEALED_BYTES) {
      Log.w(logTag, "ring.unopened: type=$type: r is not a 797-byte seal")
      trace("ring.unopened", "no_seal")
      return
    }
    val um = ctx.getSystemService(Context.USER_SERVICE) as android.os.UserManager
    if (!um.isUserUnlocked) {
      Log.w(logTag, "ring.unopened_locked: type=$type: the phone has not been unlocked since boot")
      trace("ring.unopened_locked", null)
      if (start) postLockedRing(ctx, r, rText, tag)
      return
    }
    if (tag.isBlank()) {
      Log.w(logTag, "ring.unopened: type=$type carries no tag")
      trace("ring.unopened", "no_tag")
      return
    }
    val account = try {
      PushTagStore.accountFor(ctx, tag)
    } catch (e: PushTagStore.TagTableUnreadableException) {
      Log.e(logTag, "ring.unopened: push.tag_store_unreadable: ${e.javaClass.simpleName}")
      trace("ring.unopened", "tag_store_unreadable")
      return
    }
    if (account == null) {
      Log.w(logTag, "ring.unopened: push.tag_unknown: the ring's tag names no account on this phone")
      trace("push.tag_unknown", null)
      return
    }
    // The cross-account guard every call wake had: the call machinery is the signed-in
    // account's, and a ring for another account on this phone is not its to show.
    val active = WakeDispatch.activeUser(ctx)
    if (active.isNullOrBlank() || active != account) {
      Log.i(logTag, "ring dropped: it is for an account that is not signed in on this phone")
      trace("not_active_account", null)
      return
    }
    val directory = WakeDirectory.loadForActive(ctx, account, active)
    val mailboxId = directory?.ringMailboxId
    if (directory == null || mailboxId == null || directory.ringKeys.isEmpty()) {
      Log.w(logTag, "ring.unopened: type=$type: the directory holds no ring keys or no mailbox")
      trace("ring.unopened", "no_ring_keys")
      return
    }
    val opened = try {
      RingSeal.open(r, mailboxId, directory.ringKeys)
    } catch (e: RingSeal.Failure) {
      Log.w(logTag, "ring.unopened: type=$type: ${e.javaClass.simpleName}")
      trace("ring.unopened", "not_opened")
      return
    }
    if ((opened.phase == "start") != start) {
      Log.w(logTag, "ring.unopened: type=$type carries a seal of phase ${opened.phase}")
      trace("ring.unopened", "phase_mismatch")
      return
    }
    // A ring START under the account's own ring key names the account as its caller: the own key
    // carries only the ring's end between this account's devices (`call.taken`). It never rings
    // (the JS rule: CallManager drops an invite the active user authored).
    // MUTATION: taken — this account's own device rings itself.
    if (start && opened.callerUserId == account) {
      Log.w(logTag, "ring.own_account_start: a ring start under the account's own key is not shown")
      trace("ring.unopened", "own_account_start")
      return
    }
    val envelope = ringEnvelope(opened, account, rText, tag)
    Log.i(logTag, "ring opened: type=$type kind=${opened.callKind}")
    if (start) {
      val sentS = if (wake.has("ts")) wake.optLong("ts") else null
      val why = ringStaleness(opened.startedAtMs, sentS, System.currentTimeMillis())
      if (why != null) {
        Log.i(logTag, "$why: the ring is not shown")
        trace(why, null)
        return
      }
      // Its end came first, or before a restart. MUTATION: not read — it rings for a call
      // that is over.
      // By the ring, never the call id alone: a group call's next invitation rings.
      if (RingMemory.takeEndedBeforeRing(ctx, opened.callId, opened.ringId, opened.callerUserId)) {
        Log.i(logTag, "call.ring_ended_before_it_rang")
        trace("call.ring_ended_before_it_rang", null)
        markCancelled(opened.callId)
        return
      }
      trace("rang", null)
    }
    if (!start && !endsItsRing(ctx, opened, account, logTag)) return
    handleCallEvent(ctx, envelope, envelope.toString())
  }

  /**
   * Whether an opened `ring.end` ends the ring of its call: the seal is the account's own (its
   * key is the own ring key, so its caller is the account: another device of it took the call),
   * or a ring of that call id was handed here from the caller the seal names. Anything else is
   * dropped by name and ends nothing (the JS rule, `CallKeepService.endRingFromPush`).
   */
  private fun endsItsRing(ctx: Context, opened: RingSeal.Opened, account: String, logTag: String): Boolean {
    val own = opened.callerUserId == account
    val ringing = RingMemory.ringingCaller(ctx, opened.callId, opened.ringId)
    if (ringing == null) {
      // The end came first, or the ring's record went with a restart: remembered, so the
      // ring that comes inside the window never rings.
      RingMemory.endedBeforeRing(ctx, opened.callId, opened.ringId, if (own) null else opened.callerUserId)
      Log.i(logTag, "call.ring_end_before_ring: remembered for the ring window")
      return own
    }
    if (own) return true
    if (ringing != opened.callerUserId) {
      Log.w(logTag, "call.ring_end_caller_mismatch: the end names another caller than its ring")
      return false
    }
    return true
  }

  /** The call envelope of an opened ring: the names the rest of this object and JS read. */
  private fun ringEnvelope(o: RingSeal.Opened, account: String, rText: String, tag: String): JSONObject {
    val mesh = o.callKind == CALL_KIND_MESH
    val type = when {
      o.phase != "start" -> EVENT_ENDED
      mesh -> EVENT_GROUP_INVITE
      else -> EVENT_INVITE
    }
    return JSONObject().apply {
      put("kind", WakeComposer.KIND)
      put("v", WakeComposer.VERSION)
      put("type", type)
      put("callId", o.callId)
      put("callerUserId", o.callerUserId)
      put("callerDeviceId", o.callerDeviceId)
      put("recipientUserId", account)
      put("hasVideo", o.hasVideo)
      put("callKind", o.callKind)
      // The ring's own time: the stale guard reads it, and a group ring is told apart by it.
      put("timestamp", o.startedAtMs)
      // A group ring's invitation (its CallKit UUID input on the iPhone); a 1:1 ring's start.
      put("startedAt", if (mesh) o.ringId else java.time.Instant.ofEpochMilli(o.startedAtMs).toString())
      if (o.partyUserIds.isNotEmpty()) put("partyUserIds", o.partyUserIds.joinToString(","))
      put("ringDepositId", o.ringDepositId)
      put("r", rText)
      put("t", tag)
      put("ringState", RING_STATE_OPENED)
    }
  }

  /**
   * "Incoming call", no name, under the ring's locked id: the phone has not been unlocked
   * since boot, so nothing that names the caller can be read. Accept and Open carry `r` and
   * `t` to JS, which opens the ring itself after the unlock.
   */
  private fun postLockedRing(ctx: Context, r: ByteArray, rText: String, tag: String) {
    val callId = RingSeal.lockedCallId(r)
    if (suppressedAsCancelled(JSONObject(), callId)) return
    val envelope = JSONObject().apply {
      put("type", EVENT_INVITE)
      put("callId", callId)
      put("hasVideo", false)
      put("callKind", "p2p")
      put("r", rText)
      put("t", tag)
      put("ringState", RING_STATE_LOCKED)
    }
    createCallsChannel(ctx)
    postIncomingCallNotification(ctx, envelope, envelope.toString(), callId)
  }

  private fun handleInvite(
    ctx: Context,
    envelope: JSONObject,
    rawBody: String,
    callId: String,
  ) {
    if (suppressedAsCancelled(envelope, callId)) {
      Log.i(TAG, "invite suppressed (cancelled) call=${LogTag.of(ctx, callId)}")
      return
    }
    // Staleness guard — server wall-clock dispatch time. A replayed/late
    // invite must not ring the full window (mirror of CallManager.isStaleInvite).
    // An opened ring was judged by [ringStaleness] already, on the server's second: it is not
    // judged a second time on this phone's clock alone.
    val ts = envelope.optLong("timestamp", 0L)
    val judged = envelope.optString("ringState") == RING_STATE_OPENED
    if (!judged && ts > 0 && System.currentTimeMillis() - ts > STALE_INVITE_MS) {
      Log.i(TAG, "invite suppressed (stale ${System.currentTimeMillis() - ts}ms) call=${LogTag.of(ctx, callId)}")
      return
    }
    // An opened ring's caller, for its end to be judged by ([endsItsRing]).
    val ringCaller = envelope.optString("callerUserId")
    if (envelope.optString("ringState") == RING_STATE_OPENED && ringCaller.isNotBlank()) {
      RingMemory.ringing(ctx, callId, ringIdOfEnvelope(envelope), ringCaller)
    }

    // Foreground: the WS invite seats the call and the in-app incoming modal +
    // AndroidCallAudioDriver own the ring — hand the payload to JS (it dedupes
    // by callId against a WS-seated call, exactly like iOS handleVoIPNotification)
    // instead of double-ringing with a system notification. The bus listener
    // lives exactly as long as a real JS subscriber (OnStartObserving /
    // OnStopObserving in AnchatNtfyModule), so a true dispatch means JS
    // actually received it; during the boot window before the subscriber
    // attaches, dispatch is false and the notification falls through.
    if (isAppForeground() && CallEventBus.dispatch("call.invite", rawBody)) {
      Log.i(TAG, "invite dispatched to foreground JS call=${LogTag.of(ctx, callId)}")
      return
    }

    postIncomingCallNotification(ctx, envelope, rawBody, callId)
  }

  private fun postIncomingCallNotification(
    ctx: Context,
    envelope: JSONObject,
    rawBody: String,
    callId: String,
  ) {
    val locked = envelope.optString("ringState") == RING_STATE_LOCKED
    val callerName = if (locked) LOCKED_TITLE else callerNameOf(ctx, envelope)
    val hasVideo = envelope.optBoolean("hasVideo", false)
    val mesh = envelope.optString("callKind") == CALL_KIND_MESH
    val bodyText = when {
      locked -> LOCKED_TEXT
      mesh -> groupCallText(ctx, envelope, hasVideo)
      hasVideo -> "Incoming video call"
      else -> "Incoming voice call"
    }

    val openPi = activityPendingIntent(ctx, ACTION_OPEN, rawBody, callId)
    val acceptPi = activityPendingIntent(ctx, ACTION_ACCEPT, rawBody, callId)
    val declinePi = declinePendingIntent(ctx, rawBody, callId)

    val caller = Person.Builder().setName(callerName).setImportant(true).build()

    val builder = NotificationStyle.apply(ctx, NotificationCompat.Builder(ctx, CALLS_CHANNEL_ID))
      .setContentTitle(callerName)
      .setContentText(bodyText)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setOngoing(true)
      .setAutoCancel(false)
      .setTimeoutAfter(NOTIFICATION_TIMEOUT_MS)
      .setContentIntent(openPi)
      // FSI wakes the screen and launches the trampoline directly when the
      // device is locked/screen-off (the alarm-clock/incoming-call carve-out).
      .setFullScreenIntent(openPi, true)
      .addPerson(caller)
      // CallStyle renders the system incoming-call UI on 31+ (and supplies the
      // Accept/Decline actions — do NOT addAction alongside it); the compat
      // builder degrades to a regular actions row below 31.
      .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, declinePi, acceptPi))

    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && !nm.canUseFullScreenIntent()) {
      // FSI special access is revocable on 34+. Sideload installs grant it by
      // default; if the user revoked it the notification degrades to a sticky
      // heads-up (still answerable) — log so a "phone didn't light up" report
      // is diagnosable.
      Log.w(TAG, "full-screen-intent access not granted — incoming call shows as heads-up only")
    }
    // The channel is SILENT (a FIRED full-screen-intent does not play the
    // channel sound anyway). CallRingtonePlayer is the single ring source and
    // loops the system ringtone itself, so FLAG_INSISTENT (which would loop the
    // channel's now-nonexistent sound) is pointless here.
    val notification = builder.build()
    nm.notify(notificationId(callId), notification)
    // Idempotent: when another call owns the ring it is already playing, and
    // keeps it (CallRingtonePlayer — one ring, one owner).
    CallRingtonePlayer.start(ctx, callId)
    // No caller name in the log: a name is personal data and logcat is readable.
    Log.i(TAG, "incoming-call notification posted call=${LogTag.of(ctx, callId)} video=$hasVideo")
  }

  /**
   * A group call ring's line: "Group video call · with B" / "… +1",
   * the others named from the same directory as the caller (never from the wake).
   */
  private fun groupCallText(ctx: Context, envelope: JSONObject, hasVideo: Boolean): String {
    val kind = if (hasVideo) "Group video call" else "Group voice call"
    val adder = envelope.optString("callerUserId")
    val recipient = envelope.optString("recipientUserId")
    val others = envelope.optString("partyUserIds").split(",")
      .filter { it.isNotBlank() && it != adder && it != recipient }
    // "Show in notifications: Nothing": nobody in the call is named.
    if (others.isEmpty() || !expo.modules.anchatnotify.NotificationShown.namesShown(ctx)) return kind
    val directory = WakeDirectory.loadForActive(ctx, recipient, WakeDispatch.activeUser(ctx))
    val first = directory?.userName(others[0]) ?: GENERIC_CALLER
    val more = if (others.size > 1) " +${others.size - 1}" else ""
    return "$kind · with $first$more"
  }

  /**
   * Who is calling. A wake carries only `callerUserId`: the name comes from the
   * account's notification directory. The app's own hand-over carries the name it
   * already knows. "Someone" is shown ONLY when the directory has no entry, and
   * that is logged as the fact it is.
   */
  private fun callerNameOf(ctx: Context, envelope: JSONObject): String {
    // "Show in notifications: Nothing": the ring names nobody, the app does.
    // MUTATION: the setting not read — a ring on a locked phone shows the caller's name.
    if (!expo.modules.anchatnotify.NotificationShown.namesShown(ctx)) return HIDDEN_CALLER
    // A server wake names nobody: whatever a `callerName` in it says is not
    // believed, the name is the directory's. Only the app's own hand-over (no
    // kind) carries a name its JS resolved from the contact it holds.
    val isWake = envelope.optString("kind") == WakeComposer.KIND
    val given = envelope.optString("callerName")
    if (!isWake && given.isNotBlank()) return given
    val directory = WakeDirectory.loadForActive(
      ctx, envelope.optString("recipientUserId"), WakeDispatch.activeUser(ctx),
    )
    val named = directory?.userName(envelope.optString("callerUserId"))
    if (named == null) {
      Log.w(
        TAG,
        "caller unnamed: ${if (directory == null) "no directory" else "no directory entry"}: showing a generic name",
      )
    }
    return named ?: GENERIC_CALLER
  }

  /** Cancel the incoming-call notification for a callId (idempotent). */
  fun cancel(ctx: Context, callId: String) {
    if (callId.isBlank()) return
    // Single choke point for every stop path (call.ended, native Accept/Decline).
    // Stops the ring only when it is this call's: a late/stale cancel for an
    // OLDER call, or the dismissal of a call refused as busy, must NOT silence
    // the call that is ringing. The notification dismissal stays callId-scoped.
    CallRingtonePlayer.stopFor(callId)
    RingMemory.forgetRinging(ctx, callId)
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    nm.cancel(notificationId(callId))
  }

  /**
   * Stop the active incoming ring + dismiss its notification. Called from JS when
   * the call leaves RINGING via the in-app overlay (accept/decline), which does
   * NOT go through the call.ended/native-button cancel paths.
   */
  fun stopActiveRing(ctx: Context) {
    // Stop and learn the owner in one step: a read, then a stop, could stop a
    // ring that started in between.
    val id = CallRingtonePlayer.stopAny() ?: return
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    nm.cancel(notificationId(id))
  }

  /**
   * Ring for the call JS has seated and is ringing in-app. JS knows which call
   * rings; it takes the ring, so the owner is always the call on screen.
   */
  fun ringFor(ctx: Context, callId: String) {
    CallRingtonePlayer.ringFor(ctx, callId)
  }

  fun markCancelled(callId: String) {
    if (callId.isBlank()) return
    pruneCancelled()
    cancelledCallIds[callId] = System.currentTimeMillis()
    // The group ring it ended (0: none seen here, e.g. one the app rang itself).
    cancelledRingTs[callId] = groupRingTs[callId] ?: 0L
  }

  /**
   * Whether a ring for [callId] is one a cancel already ended. A 1:1 call's id
   * rings once: any cancel suppresses it. A group call's ring ([isGroupRing])
   * whose invitation is newer than the ring the cancel ended is a new
   * invitation of the same call: the cancel is forgotten and it rings. Records
   * the group ring it lets through.
   */
  private fun suppressedAsCancelled(envelope: JSONObject, callId: String): Boolean {
    pruneCancelled()
    val group = isGroupRing(envelope)
    val ts = envelope.optLong("timestamp", 0L)
    if (cancelledCallIds.containsKey(callId)) {
      if (!group || ts <= (cancelledRingTs[callId] ?: 0L)) return true
      cancelledCallIds.remove(callId)
      cancelledRingTs.remove(callId)
      Log.i(TAG, "group invite supersedes its call's earlier cancel")
    }
    if (group && ts > 0L) groupRingTs[callId] = ts
    return false
  }

  /**
   * The ring id an opened ring's envelope carries: a group ring's invitation (`startedAt`, the
   * seal's `ring_id`, [ringEnvelope]), "" for a 1:1 ring.
   */
  private fun ringIdOfEnvelope(envelope: JSONObject): String =
    if (envelope.optString("callKind") == CALL_KIND_MESH) envelope.optString("startedAt") else ""

  /** A ring into a group call: the server's group wake, or one that says `callKind: "mesh"`. */
  private fun isGroupRing(envelope: JSONObject): Boolean =
    envelope.optString("type") == EVENT_GROUP_INVITE ||
      envelope.optString("callKind") == "mesh"

  /**
   * Post the incoming-call full-screen-intent for a call that arrived over the
   * WS signaling channel while the app was alive in the BACKGROUND. No ntfy push
   * fires in that case (the live WS already delivered the invite), and the React
   * overlay is not visible when backgrounded — so without this the call rings
   * nowhere. Same surface as the ntfy-push path (postIncomingCallNotification),
   * so Accept/Decline route through the identical trampoline. The JS caller
   * (CallKeepService.android.presentIncomingCall) has already decided the app is
   * backgrounded; foreground keeps the in-app modal. Never throws.
   */
  fun presentIncoming(ctx: Context, payloadJson: String) {
    try {
      val envelope = parseCallEnvelope(payloadJson)
      if (envelope == null) {
        Log.w(TAG, "presentIncoming: unparseable payload")
        return
      }
      val callId = envelope.optString("callId")
      if (suppressedAsCancelled(envelope, callId)) {
        Log.i(TAG, "presentIncoming suppressed (cancelled) call=${LogTag.of(ctx, callId)}")
        return
      }
      // The ring this phone opened posted its own notification first, with the whole opened
      // envelope (caller, kind, seal) behind its Accept and Open. JS asks again when its
      // CallManager seats the same call (the app alive in the background): reposting replaced
      // those intents with JS's shorter payload, whose Accept JS then refused, and the call was
      // never answered (Pixel, app swiped). The ring's own is kept.
      if (isPosted(ctx, callId)) {
        Log.i(TAG, "presentIncoming kept the ring's own notification call=${LogTag.of(ctx, callId)}")
        return
      }
      // Ensure the calls channel exists — it's normally created when the ntfy
      // FGS starts, but this WS path is independent of the FGS lifecycle, and
      // notifying an uncreated channel is a SILENT no-op on API 26+. Idempotent.
      createCallsChannel(ctx)
      postIncomingCallNotification(ctx, envelope, payloadJson, callId)
    } catch (e: Exception) {
      Log.w(TAG, "presentIncoming failed: ${e.javaClass.simpleName}")
    }
  }

  private fun pruneCancelled() {
    val cutoff = System.currentTimeMillis() - CANCELLED_TTL_MS
    for ((id, at) in cancelledCallIds) {
      if (at < cutoff) {
        cancelledCallIds.remove(id)
        cancelledRingTs.remove(id)
      }
    }
    // A ring older than the stale window rings nowhere: its stamp is not needed.
    val staleBefore = System.currentTimeMillis() - STALE_INVITE_MS
    for ((id, ts) in groupRingTs) {
      if (ts < staleBefore) groupRingTs.remove(id)
    }
  }

  private fun notificationId(callId: String): Int = callId.hashCode()

  /** Whether this call's incoming notification is showing now. */
  private fun isPosted(ctx: Context, callId: String): Boolean {
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
    val id = notificationId(callId)
    return nm.activeNotifications.any { it.id == id }
  }

  // ---------------------------------------------------------------------------
  // Pending action handover (native → JS across process/JS boot)
  // ---------------------------------------------------------------------------

  /**
   * Persist the user's notification action so JS can consume it after boot.
   * The payload travels WITH the action, so unlike iOS's pendingAnswerCallUUID
   * stash there is no cross-time correlation: JS seats the call from this very
   * payload and, when action == accept, answers it immediately.
   *
   * Sealed at rest (`call-action`, [PhoneRecords]). The trampoline calls this on the main thread:
   * the record is in memory at once and its file follows behind, so the launch never waits on it.
   */
  fun persistPendingAction(ctx: Context, action: String, payload: String) {
    PhoneRecords.callAction(ctx).set(pendingRecord(action, payload, System.currentTimeMillis()))
  }

  /** Read-and-clear the pending action. Returns null when absent or expired. */
  fun consumePendingAction(ctx: Context): Triple<String, String, Long>? {
    val slot = PhoneRecords.callAction(ctx)
    val text = slot.get()
    // Read and clear whatever was read: an expired or unreadable one is spent too.
    slot.set(null)
    val o = parse(text) ?: return null
    val action = o.optString(KEY_PENDING_ACTION)
    val payload = o.optString(KEY_PENDING_PAYLOAD)
    val ts = o.optLong(KEY_PENDING_AT, 0L)
    if (action.isBlank() || payload.isBlank()) return null
    if (System.currentTimeMillis() - ts > PENDING_TTL_MS) return null
    return Triple(action, payload, ts)
  }

  fun clearPendingIfMatches(ctx: Context, callId: String) {
    val slot = PhoneRecords.callAction(ctx)
    val o = parse(slot.get()) ?: return
    val pendingCallId = try {
      JSONObject(o.optString(KEY_PENDING_PAYLOAD)).optString("callId")
    } catch (_: Exception) {
      ""
    }
    if (pendingCallId == callId) slot.set(null)
  }

  /** The record of a pending action: `{"v":1,"action","payload","at"}`. */
  fun pendingRecord(action: String, payload: String, at: Long): String =
    JSONObject().put("v", 1).put(KEY_PENDING_ACTION, action).put(KEY_PENDING_PAYLOAD, payload)
      .put(KEY_PENDING_AT, at).toString()

  /** The account a pending action's ring was opened for, or null when it names none. */
  fun pendingRecipientOf(record: String): String? = try {
    JSONObject(JSONObject(record).optString(KEY_PENDING_PAYLOAD)).optString("recipientUserId").ifEmpty { null }
  } catch (_: Exception) {
    null
  }

  private fun parse(text: String?): JSONObject? = try {
    text?.let { JSONObject(it) }
  } catch (_: Exception) {
    null
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Best-effort live event to JS; returns false when no listener is alive. */
  fun dispatchToJs(event: String, payload: String): Boolean = CallEventBus.dispatch(event, payload)

  private fun isAppForeground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }

  private fun activityPendingIntent(
    ctx: Context,
    action: String,
    payload: String,
    callId: String,
  ): PendingIntent {
    val intent = Intent(ctx, CallActionActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      putExtra(EXTRA_ACTION, action)
      putExtra(EXTRA_PAYLOAD, payload)
      putExtra(EXTRA_CALL_ID, callId)
    }
    // Distinct requestCode per (callId, action) so accept/open/decline PIs for
    // the same call never collapse into one another (PendingIntent identity
    // ignores extras).
    val requestCode = (callId + action).hashCode()
    return PendingIntent.getActivity(
      ctx, requestCode, intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun declinePendingIntent(ctx: Context, payload: String, callId: String): PendingIntent {
    val intent = Intent(ctx, CallActionReceiver::class.java).apply {
      putExtra(EXTRA_PAYLOAD, payload)
      putExtra(EXTRA_CALL_ID, callId)
    }
    val requestCode = (callId + ACTION_DECLINE).hashCode()
    return PendingIntent.getBroadcast(
      ctx, requestCode, intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  /**
   * Create the incoming-call channel. Fresh id (Android locks a channel's
   * importance/sound at first creation — the _v2 channel-id bump exists to drop
   * the sound from the immutable _v1 channel): lockscreen-public, IMPORTANCE_HIGH
   * so a backgrounded/killed app surfaces the full-screen-intent. The channel is
   * SILENT — a FIRED FSI does not play the channel sound anyway, so the ringtone
   * + vibration are owned by CallRingtonePlayer as the single ring source —
   * started on post or by JS (ringFor), stopped by the owning call's cancel,
   * by stopActiveRing, or by its own timeout.
   */
  fun createCallsChannel(ctx: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    // Remove the stale sound-bearing v1 channel on upgrade (idempotent; safe to
    // call on every createCallsChannel path — FGS start + presentIncoming).
    nm.deleteNotificationChannel(CALLS_CHANNEL_ID_LEGACY)
    val channel = NotificationChannel(
      CALLS_CHANNEL_ID,
      "Incoming calls",
      NotificationManager.IMPORTANCE_HIGH,
    ).apply {
      description = "Incoming voice and video calls"
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      setShowBadge(false)
      enableVibration(false)
      // The ringtone + vibration are played by CallRingtonePlayer (a FIRED FSI does
      // not play the channel sound), so the channel itself is SILENT to keep exactly
      // one ring source.
      setSound(null, null)
    }
    nm.createNotificationChannel(channel)
  }
}
