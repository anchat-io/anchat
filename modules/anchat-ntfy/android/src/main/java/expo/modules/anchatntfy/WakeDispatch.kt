package expo.modules.anchatntfy

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.util.Log
import expo.modules.anchatnotify.PushTagStore
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * The transport a wake arrived by. Push follows the channel the app was built
 * for: the APK (`direct`) holds its own ntfy stream,
 * the Google Play build (`play`) is woken by FCM. One build has one of them; the
 * label and the log tag are what a log line says about which.
 */
enum class WakeTransport(val label: String, val logTag: String) {
  NTFY("ntfy", "AnchatNtfy"),
  FCM("fcm", "AnchatFcm"),
}

/**
 * The ONE path from a push to what the device does with it, whatever carried the
 * push. A wake is one JSON object: the body of an
 * ntfy message, or the `wake` entry of an FCM data message. Both transports hand
 * that string here and nothing else decides what a wake becomes.
 *
 * It also holds what the dispatch needs and no transport owns: the account signed
 * in on this device (the cross-account guard, and whose notification directory is
 * opened), whether the app is in front and which chat it shows (the foreground
 * suppression), the channels a notification is posted on. They used to live in
 * the ntfy service's companion, which a Play build never starts.
 */
object WakeDispatch {
  const val MESSAGE_CHANNEL_ID = "anchat_ntfy_messages"

  // Twin of MESSAGE_CHANNEL_ID with no sound and no vibration.
  //
  // Android ties the heads-up banner to whether a notification ALERTS, so
  // setSilent(true) removes the banner along with the sound — the whole point
  // of the quiet push is that the banner still shows. Sound and vibration are
  // properties of the CHANNEL, not of the notification, so the only way to get
  // "banner yes, sound no" is a second channel that is identical except for
  // those two. IMPORTANCE_HIGH is what keeps the banner; the missing sound is
  // what makes it quiet. This matches what iOS does when the aps payload
  // carries no `sound` key.
  const val MESSAGE_QUIET_CHANNEL_ID = "anchat_ntfy_messages_quiet"

  // The account signed in and the app's title live in their own record (`wake-state`,
  // [PhoneRecords]), sealed, apart from the ntfy subscription's (`push-subscription`): a stop of the
  // subscription clears that record only, and the account signed in is not the subscription's to
  // forget. A build with no subscription writes it too.
  private const val KEY_ACTIVE_USER = "activeUserId"
  private const val KEY_APP_NAME = "appName"
  const val DEFAULT_APP_NAME = "AnChat"

  // Whether the app currently has a resumed Activity (foreground). Written by
  // AnchatNtfyModule on lifecycle transitions. Defaults to false so a process
  // with no RN/Activity layer — the app was killed and only a service runs —
  // NEVER suppresses a notification.
  @Volatile
  var appForeground: Boolean = false

  // The conversation the user is currently viewing (ChatScreen), or null.
  // Written by AnchatNtfyModule.setActiveConversation from JS. Combined with
  // appForeground it suppresses a message notification for the chat that is
  // already open on screen — the Android counterpart of the iOS foreground
  // suppression in PushNotificationService.setupNotificationHandler. In-memory
  // (not persisted): it only matters while the app is alive + foreground, and
  // resets to null when the process dies, so a stale value can never mis-drop
  // a background push.
  @Volatile
  var activeConversationId: String? = null

  // The id of a notification whose push carried none of its own.
  private val notifSeq = AtomicInteger(1000)

  /** The next of those ids, for a wake the app hands back ([PositionWake], `postResolvedWake`). */
  fun nextNotificationId(): Int = notifSeq.incrementAndGet()

  /**
   * Record the currently-active account's internal userId (login / switch), or
   * clear it (logout). A wake whose tag maps to another account is dropped
   * (several accounts on one phone), and the composer opens the
   * notification directory of this account only.
   */
  fun setActiveUser(ctx: Context, userId: String?) {
    val state = State.parse(PhoneRecords.wakeState(ctx).get())
    writeState(ctx, userId?.ifBlank { null }, state.appName)
  }

  /**
   * The account signed in, or null when there is none. A record that cannot be read this once
   * also answers null, and says `wake.state_unreadable` (the next call reads again): every caller
   * then acts as on a phone with no account signed in. A ring and an FCM wake are dropped, and the
   * stream's catch-up pulls nothing; a deposit or position wake is passed to its task, whose own
   * read of the session decides; a wake composed here opens no directory and posts the generic
   * wording.
   */
  fun activeUser(ctx: Context): String? {
    val slot = PhoneRecords.wakeState(ctx)
    val text = slot.get()
    if (!slot.loaded()) Log.e(TAG, "wake.state_unreadable: the account signed in cannot be read now")
    return State.parse(text).activeUserId
  }

  fun appName(ctx: Context): String = State.parse(PhoneRecords.wakeState(ctx).get()).appName

  /**
   * The whole state at once, read from nothing: the subscription's start knows both, and a start
   * on the main thread must not wait for the record's first read.
   */
  internal fun setState(ctx: Context, userId: String, appName: String) =
    writeState(ctx, userId.ifBlank { null }, appName)

  private fun writeState(ctx: Context, userId: String?, appName: String) {
    // The same state again writes nothing ([RecordSlot.set]).
    PhoneRecords.wakeState(ctx).set(stateRecord(userId, appName))
  }

  /**
   * The record of the state: `{"v":1,"activeUserId","appName"}`; null (no record) when no account
   * is signed in and the title is the default.
   */
  fun stateRecord(activeUserId: String?, appName: String): String? {
    if (activeUserId == null && appName == DEFAULT_APP_NAME) return null
    val o = JSONObject().put("v", 1).put(KEY_APP_NAME, appName)
    if (activeUserId != null) o.put(KEY_ACTIVE_USER, activeUserId)
    return o.toString()
  }

  /** The state as its record holds it; none is no account and the default title. */
  data class State(val activeUserId: String?, val appName: String) {
    companion object {
      fun parse(text: String?): State {
        val o = try {
          text?.let { JSONObject(it) }
        } catch (_: Exception) {
          null
        } ?: return State(null, DEFAULT_APP_NAME)
        return State(
          o.optString(KEY_ACTIVE_USER).ifBlank { null },
          o.optString(KEY_APP_NAME).ifBlank { DEFAULT_APP_NAME },
        )
      }
    }
  }

  private const val TAG = "AnchatWake"

  /**
   * Act on one wake. [body] is the wake's JSON; [messageId] the transport's own id
   * for the message that carried it (it names the notification, so a redelivery
   * replaces rather than repeats), empty when it gave none.
   */
  fun handle(ctx: Context, transport: WakeTransport, body: String, messageId: String) {
    // The wake timeline's first mark, read before anything else is done with the wake.
    val receivedAt = SystemClock.elapsedRealtime()
    // Short-lived records past their time go, behind: nothing on the wake's way.
    PhoneRecords.sweep(ctx)
    // Wake branch: the server tells a device its one-time prekey pool
    // ran low. Not a message: it is handed to the running app's JS or to a
    // headless task and NEVER becomes a notification, so it is decided before
    // anything that could render the body. Its account is its tag's.
    val prekeysLowEnvelope = PrekeysLowWake.parse(body)
    if (prekeysLowEnvelope != null) {
      val account = tagAccount(ctx, transport, PrekeysLowWake.TYPE, prekeysLowEnvelope.optString(KEY_TAG)) ?: return
      PrekeysLowWake.handle(ctx, account, prekeysLowEnvelope, activeUser(ctx))
      return
    }
    // A holder's want wake: handed to a headless task, NEVER a notification, so it
    // too is decided before anything that could render the body.
    val archiveWantsEnvelope = ArchiveWantsWake.parse(body)
    if (archiveWantsEnvelope != null) {
      val account = tagAccount(ctx, transport, ArchiveWantsWake.TYPE, archiveWantsEnvelope.optString(KEY_TAG)) ?: return
      ArchiveWantsWake.handle(ctx, account, activeUser(ctx))
      return
    }

    // EVERY other push is a content-free wake: ids only, and the
    // device names the notification itself from its notification directory.
    // There is no other path: a body that is not a wake is said and dropped,
    // never rendered as text.
    val wake = WakeComposer.parse(body)
    if (wake == null) {
      Log.w(transport.logTag, "${transport.label} message is not a wake envelope (bodyLen=${body.length}): nothing posted")
      return
    }
    // NO WAKE NAMES AN ACCOUNT (a deposit, a ring, or any other):
    // each carries this device's tag `t`, mapped on this phone before the cross-account check.
    // A tag the table does not hold is `push.tag_unknown`, never the active account, and a
    // `recipientUserId` a wake might still carry is never read.
    // A ring and its end: the tag names the account, the seal the call. Opened, or said why
    // not, by the call path alone; never composed as a message.
    val wakeType = wake.optString("type")
    if (wakeType == WakeComposer.TYPE_RING || wakeType == WakeComposer.TYPE_RING_END) {
      CallNotifications.handleRingWake(ctx, transport.logTag, wake)
      return
    }
    // MUTATION: `recipientUserId` read in place of the tag — a wake naming an account is believed.
    val account = tagAccount(ctx, transport, wakeType, wake.optString(KEY_TAG)) ?: return
    // From here the wake may become a message notification: its timeline opens ([WakeTimeline]). It closes at the post, at the task's end, or below when no task started.
    WakeTimeline.begin(receivedAt)
    if (wakeType == DepositWake.TYPE) {
      val tasked = DepositWake.handle(ctx, account, wake.optBoolean(DepositWake.KEY_BACKGROUND, false), activeUser(ctx))
      if (!tasked) WakeTimeline.end("deposit_no_task")
      return
    }
    // A wake about an item names its position on the account's own feed, never the
    // item: the app reads it there and hands the wake back with the ids (`postResolvedWake`).
    // MUTATION: composed here as it came — every public group's message reads "AnChat / New
    // message", a muted one included, and a badge dismisses nothing.
    if (PositionWake.positionOf(wake) != null) {
      val tasked = PositionWake.handle(ctx, account, wake, body, messageId, activeUser(ctx))
      // A wake posted here with the generic wording closed its timeline at the post already.
      if (!tasked) WakeTimeline.end("position_no_task")
      return
    }
    WakeComposer.handle(
      ctx, account, wake, body, messageId, appName(ctx), activeUser(ctx), notifSeq.incrementAndGet(),
    )
    // Composed here, synchronously: a post closed the timeline; one that posted nothing (a mute,
    // the chat on screen) closes it now.
    WakeTimeline.end("composed_nothing_posted")
  }

  /** A wake's tag: 16 lowercase hex, the device's own. */
  const val KEY_TAG = "t"

  /**
   * The account [tag] names in the phone's push tag table, or null, said by name with the wake's
   * [type] (never the tag or an account).
   */
  private fun tagAccount(ctx: Context, transport: WakeTransport, type: String, tag: String): String? {
    if (tag.isBlank()) {
      Log.w(transport.logTag, "wake dropped: type=$type carries no tag")
      return null
    }
    return try {
      PushTagStore.accountFor(ctx, tag).also {
        if (it == null) Log.w(transport.logTag, "push.tag_unknown: type=$type: the wake's tag names no account on this phone")
      }
    } catch (e: PushTagStore.TagTableUnreadableException) {
      Log.e(transport.logTag, "push.tag_store_unreadable: type=$type: ${e.javaClass.simpleName}")
      null
    }
  }

  /**
   * Behind: the sealed records a wake reads are loaded, and the expired ones go ([PhoneRecords]).
   * For a transport of another module (the Play build's FCM service), when its process starts.
   */
  fun warmRecords(ctx: Context) = PhoneRecords.warm(ctx)

  /**
   * The channels a wake's notification is posted on: messages, their quiet twin,
   * calls. Creating one that exists changes nothing, so every entry that may post
   * calls this: a transport's service when it is created, and the module when the
   * app's JavaScript starts (it posts too: an opened deposit, a ring that arrived
   * over the socket), which in a Play build may be before any push ever arrived.
   */
  fun ensureChannels(ctx: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val messages = NotificationChannel(
      MESSAGE_CHANNEL_ID,
      "Messages",
      NotificationManager.IMPORTANCE_HIGH,
    ).apply {
      description = "New messages, mentions and reactions"
      setShowBadge(true)
    }
    val messagesQuiet = NotificationChannel(
      MESSAGE_QUIET_CHANNEL_ID,
      "Messages (quiet)",
      NotificationManager.IMPORTANCE_HIGH,
    ).apply {
      description = "Follow-up messages in a conversation that already alerted"
      setShowBadge(true)
      // The two lines that make this channel different from the one above.
      setSound(null, null)
      enableVibration(false)
    }
    nm.createNotificationChannel(messages)
    nm.createNotificationChannel(messagesQuiet)
    CallNotifications.createCallsChannel(ctx)
  }
}
