package expo.modules.anchatntfy

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Posting and tapping of the notifications [WakeComposer] composes — the
 * deep-link analogue of [CallNotifications] for everything that is not a ring.
 *
 * The server sends a content-free wake (ids only); the
 * composer names it from the notification directory and posts it here with a tap
 * PendingIntent that carries the ids to [MessageTapActivity]. Nothing in this
 * file reads a push body: there is one path in, [post].
 *
 * Tap → MessageTapActivity persists the pending tap (JS consumes it via
 * AnchatNtfy.consumePendingMessageTap on cold start) AND dispatches a live
 * onMessageTap event when JS is alive — the JS deep-link handler routes it
 * (`resolvePushTapRoute`) from either path. Mirror of the call trampoline.
 */
object MessageNotifications {
  private const val TAG = "AnchatNtfyMsg"

  const val EXTRA_CONVERSATION_ID = "anchat_msg_conversation_id"
  const val EXTRA_MESSAGE_ID = "anchat_msg_message_id"
  // Room (CHANNEL) message: the parent-group conversation is EXTRA_CONVERSATION_ID
  // and this carries the room's channel id so the deep-link opens the group with
  // the room selected. Empty for DIRECT/GROUP messages.
  const val EXTRA_ROOM_CONVERSATION_ID = "anchat_msg_room_conversation_id"
  // The server's notification routing type ("group_invitation" / "message_request"
  // / "" for a normal message) — the exact same field iOS carries in APNs
  // data.type. Carrying it here lets the JS tap handler route an invitation to
  // /message-requests instead of /chat, matching the APNs path (useAppLifecycle).
  // Without it, an invitation tap falls through to the group chat deep-link.
  const val EXTRA_TYPE = "anchat_msg_type"
  // The account the notification was posted for: the one its wake's tag mapped to on this
  // phone ([WakeDispatch]), or the account an opened row was for. Local only, never
  // read from a wake. A tap compares it with the account signed in when it is tapped: a
  // notification of an account switched away from opens nothing of another account's.
  const val EXTRA_ACCOUNT_ID = "anchat_msg_account_id"

  // The pending tap's record (`message-tap`, [PhoneRecords]): sealed, and gone with its window.
  private const val KEY_PENDING_CONV = "conversationId"
  private const val KEY_PENDING_MSG = "messageId"
  private const val KEY_PENDING_ROOM = "roomConversationId"
  private const val KEY_PENDING_TYPE = "type"
  private const val KEY_PENDING_ACCOUNT = "accountId"
  private const val KEY_PENDING_AT = "at"
  const val PENDING_TTL_MS = 300_000L

  /**
   * One sound per conversation per minute (the follow-ups of a burst show
   * quietly). A direct message's wake names nothing the server could
   * decide this from, so the device that opens the deposit decides it here from
   * what IT has sounded. Kept in this process's memory: a restart forgets it and
   * the first message after one sounds again, which is the harmless direction.
   */
  const val ONE_SOUND_WINDOW_MS = 60_000L

  /** When each conversation last made a sound (monotonic clock, never the wall clock). */
  private val lastSoundMs = ConcurrentHashMap<String, Long>()

  /** True when [conversationId] already made a sound within [ONE_SOUND_WINDOW_MS]. */
  fun soundedRecently(conversationId: String): Boolean {
    val last = lastSoundMs[conversationId] ?: return false
    return SystemClock.elapsedRealtime() - last < ONE_SOUND_WINDOW_MS
  }

  /**
   * Post a composed notification. When [conversationId] or [notifType] is
   * non-blank the tap deep-links through MessageTapActivity; otherwise it just
   * opens the app. [msgId] is the ntfy id used for the stable
   * notification id so a duplicate delivery collapses.
   *
   * [onlyIfShown]: the post REPLACES a notification of the same id that is still on screen
   * and is skipped otherwise (a request named once its person's profile landed: dismissed
   * stays dismissed). Every post says whether it replaced one of the same id, so a
   * notification that disappears can be traced to what took its place.
   */
  fun post(
    ctx: Context,
    accountId: String,
    title: String,
    text: String,
    conversationId: String,
    messageId: String,
    roomConversationId: String,
    notifType: String,
    msgId: String,
    rollingId: Int,
    silent: Boolean,
    onlyIfShown: Boolean = false,
  ) {
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val id = if (msgId.isNotBlank()) msgId.hashCode() else rollingId
    val shown = nm.activeNotifications.any { it.id == id }
    if (onlyIfShown && !shown) {
      Log.i(TAG, "message notification update skipped: no longer shown type=$notifType")
      return
    }
    // Channel, not setSilent. setSilent(true) tells Android the
    // notification does not alert, and Android drops the heads-up banner along
    // with the sound — leaving the message only in the shade. Sound lives on the
    // channel, so a silent-but-visible notification means posting to the quiet
    // twin instead. Same result the iOS leg gets by omitting aps["sound"].
    val channelId =
      if (silent) WakeDispatch.MESSAGE_QUIET_CHANNEL_ID
      else WakeDispatch.MESSAGE_CHANNEL_ID
    val n = NotificationStyle.apply(ctx, NotificationCompat.Builder(ctx, channelId))
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setAutoCancel(true)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setContentIntent(tapIntent(ctx, accountId, conversationId, messageId, roomConversationId, notifType, msgId))
      // The chat it is about, kept on the notification itself, so a read on another
      // device can take down this chat's notifications and no other
      // ([dismissConversationNotifications]). Its type too: a request or an invitation is
      // answered in the Requests inbox, never in a chat, so it is taken down by its type when
      // that inbox is seen ([dismissTypeNotifications]).
      .addExtras(Bundle().apply {
        putString(EXTRA_CONVERSATION_ID, conversationId)
        putString(EXTRA_ROOM_CONVERSATION_ID, roomConversationId)
        putString(EXTRA_TYPE, notifType)
      })
      .build()
    nm.notify(id, n)
    // The wake's timeline ends at its first notification ([WakeTimeline]); a post no
    // wake opened a timeline for (the app's own, from the socket) writes nothing.
    WakeTimeline.posted()
    // Only a notification that was posted to the loud channel made a sound: one
    // suppressed for the open chat never reaches here, so it does not quiet the next.
    if (!silent && conversationId.isNotBlank()) {
      lastSoundMs[conversationId] = SystemClock.elapsedRealtime()
    }
    Log.i(TAG, "message notification posted type=$notifType deepLink=${conversationId.isNotBlank()} replaced=$shown silent=$silent")
  }

  /**
   * Dismisses every posted message notification (not the service's own, not a
   * ring), on both message channels, and says so with [reason] and the count:
   * the app came to the foreground. Android's launcher badge is the count of
   * posted notifications, so this is what "updating the badge" is here. With
   * [dismissConversationNotifications] and [dismissTypeNotifications], the only removers of message
   * notifications in this app: nothing else cancels one (expo-notifications'
   * `setBadgeCountAsync(0)`, which cancels EVERY notification of the app, is never
   * called on Android: `src/services/appBadge.ts`). A read on another device
   * never comes here: it names its chat, and a count the server sent used to
   * dismiss every chat's notifications on a 0 that counted public groups alone.
   */
  fun dismissMessageNotifications(ctx: Context, reason: String) {
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val channels = setOf(
      WakeDispatch.MESSAGE_CHANNEL_ID,
      WakeDispatch.MESSAGE_QUIET_CHANNEL_ID,
    )
    var dismissed = 0
    for (sbn in nm.activeNotifications) {
      if (sbn.notification.channelId in channels) {
        nm.cancel(sbn.id)
        dismissed++
      }
    }
    Log.i(TAG, "$reason: dismissed $dismissed message notification(s)")
  }

  /**
   * Dismisses the posted message notifications of ONE chat, and says so with
   * [reason] and the count: the chat was read on another device of the account
   * (a `badge.sync` naming it, or the read cursor a pull applied). A notification
   * is the chat's when it was posted for it ([EXTRA_CONVERSATION_ID]) or for one
   * of its rooms that [conversationId] names ([EXTRA_ROOM_CONVERSATION_ID]): a
   * room's message is posted under its GROUP with the room beside it, so naming
   * the group takes its rooms' notifications down too (they open in the group,
   * as their tap does), and naming a room takes down that room's alone. Every
   * other chat's notification stays. A notification posted by a build that kept
   * no chat on it is not touched (the foreground dismissal clears it).
   */
  fun dismissConversationNotifications(ctx: Context, conversationId: String, reason: String) {
    if (conversationId.isBlank()) {
      Log.w(TAG, "$reason: names no chat: nothing dismissed")
      return
    }
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val channels = setOf(
      WakeDispatch.MESSAGE_CHANNEL_ID,
      WakeDispatch.MESSAGE_QUIET_CHANNEL_ID,
    )
    var dismissed = 0
    for (sbn in nm.activeNotifications) {
      val n = sbn.notification
      if (n.channelId !in channels) continue
      // MUTATION: matched on the channel alone — a read of one chat dismisses every
      // chat's notifications, a DM's included (the defect this replaced).
      val conv = n.extras.getString(EXTRA_CONVERSATION_ID)
      val room = n.extras.getString(EXTRA_ROOM_CONVERSATION_ID)
      if (conv == conversationId || room == conversationId) {
        nm.cancel(sbn.id)
        dismissed++
      }
    }
    Log.i(TAG, "$reason: dismissed $dismissed notification(s) of one chat")
  }

  /**
   * Dismisses the posted message notifications whose type is one of [types], and says so with
   * [reason], the types and the count: the Requests inbox was seen, and the notifications of the
   * requests, invitations and join requests it lists go with it. Their tap opens that inbox, not a
   * chat, so opening a chat ([dismissConversationNotifications]) never took them down, and the
   * launcher badge (the count of posted notifications) stayed until the user cleared them by hand.
   *
   * The type is the one [post] keeps on each notification ([EXTRA_TYPE]). A notification posted
   * by a build that kept no type is not touched: it goes when it is tapped or cleared. Every
   * other notification stays.
   */
  fun dismissTypeNotifications(ctx: Context, types: Set<String>, reason: String) {
    if (types.isEmpty()) {
      Log.w(TAG, "$reason: names no type: nothing dismissed")
      return
    }
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val channels = setOf(
      WakeDispatch.MESSAGE_CHANNEL_ID,
      WakeDispatch.MESSAGE_QUIET_CHANNEL_ID,
    )
    var dismissed = 0
    for (sbn in nm.activeNotifications) {
      val n = sbn.notification
      if (n.channelId !in channels) continue
      // MUTATION: the type not read — a request's notification outlives the inbox it opens.
      val type = n.extras.getString(EXTRA_TYPE)
      if (type == null || type !in types) continue
      nm.cancel(sbn.id)
      dismissed++
    }
    Log.i(TAG, "$reason: dismissed $dismissed notification(s) of type ${types.sorted().joinToString(",")}")
  }

  private fun tapIntent(
    ctx: Context,
    accountId: String,
    conversationId: String,
    messageId: String,
    roomConversationId: String,
    notifType: String,
    msgId: String,
  ): PendingIntent {
    // With a conversationId OR a routing type (e.g. "subscription"), route
    // through the trampoline so the tap can persist + dispatch the deep-link.
    // Without either, open the app directly — nothing to
    // route on.
    val intent = if (conversationId.isNotBlank() || notifType.isNotBlank()) {
      Intent(ctx, MessageTapActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        putExtra(EXTRA_CONVERSATION_ID, conversationId)
        putExtra(EXTRA_MESSAGE_ID, messageId)
        putExtra(EXTRA_ROOM_CONVERSATION_ID, roomConversationId)
        putExtra(EXTRA_TYPE, notifType)
        putExtra(EXTRA_ACCOUNT_ID, accountId)
      }
    } else {
      // No conversationId and no type → open the app directly. Reuse the ONE
      // MainActivity (see AppLaunch — never spawn a second root).
      AppLaunch.mainActivityIntent(ctx) ?: Intent()
    }
    val requestCode = (conversationId + msgId).hashCode()
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    return PendingIntent.getActivity(ctx, requestCode, intent, flags)
  }

  // ---------------------------------------------------------------------------
  // Pending tap handover (native → JS across process/JS boot)
  // ---------------------------------------------------------------------------

  /** The persisted deep-link a cold-start boot replays (mirrors NtfyPendingMessageTap in JS). */
  data class PendingMessageTap(
    val conversationId: String,
    val messageId: String,
    val roomConversationId: String,
    val type: String,
    val accountId: String,
    val ts: Long,
  )

  /**
   * Persist the tapped conversation so JS can consume it after a cold-start boot. Sealed at rest
   * (`message-tap`, [PhoneRecords]); the tap's activity calls this on the main thread, so the
   * record is in memory at once and its file follows behind.
   */
  fun persistPendingTap(
    ctx: Context,
    conversationId: String,
    messageId: String,
    roomConversationId: String,
    type: String,
    accountId: String,
  ) {
    val tap = PendingMessageTap(conversationId, messageId, roomConversationId, type, accountId, System.currentTimeMillis())
    PhoneRecords.messageTap(ctx).set(pendingRecord(tap))
  }

  /** Read-and-clear the pending tap. Returns null when absent or expired. */
  fun consumePendingTap(ctx: Context): PendingMessageTap? {
    val slot = PhoneRecords.messageTap(ctx)
    val text = slot.get()
    // Read and clear whatever was read: an expired or unreadable one is spent too.
    slot.set(null)
    val o = try {
      text?.let { JSONObject(it) }
    } catch (_: Exception) {
      null
    } ?: return null
    val conv = o.optString(KEY_PENDING_CONV)
    val type = o.optString(KEY_PENDING_TYPE)
    val ts = o.optLong(KEY_PENDING_AT, 0L)
    // A chat tap has a conversationId; a system tap (subscription) has only a
    // routing type. Either makes the pending actionable.
    if (conv.isBlank() && type.isBlank()) return null
    if (System.currentTimeMillis() - ts > PENDING_TTL_MS) return null
    return PendingMessageTap(
      conv, o.optString(KEY_PENDING_MSG), o.optString(KEY_PENDING_ROOM), type, o.optString(KEY_PENDING_ACCOUNT), ts,
    )
  }

  /** The record of a pending tap: `{"v":1,"conversationId",…,"accountId","at"}`. */
  fun pendingRecord(tap: PendingMessageTap): String =
    JSONObject().put("v", 1)
      .put(KEY_PENDING_CONV, tap.conversationId)
      .put(KEY_PENDING_MSG, tap.messageId)
      .put(KEY_PENDING_ROOM, tap.roomConversationId)
      .put(KEY_PENDING_TYPE, tap.type)
      .put(KEY_PENDING_ACCOUNT, tap.accountId)
      .put(KEY_PENDING_AT, tap.ts)
      .toString()

  /** The account a pending tap's notification was posted for, or null when it names none. */
  fun pendingAccountOf(record: String): String? = try {
    JSONObject(record).optString(KEY_PENDING_ACCOUNT).ifEmpty { null }
  } catch (_: Exception) {
    null
  }

  /** Best-effort live event to JS; returns false when no listener is alive. */
  fun dispatchToJs(
    conversationId: String,
    messageId: String,
    roomConversationId: String,
    type: String,
    accountId: String,
  ): Boolean {
    val payload = JSONObject()
      .put("conversationId", conversationId)
      .put("messageId", messageId)
      .put("roomConversationId", roomConversationId)
      .put("type", type)
      .put("accountId", accountId)
      .toString()
    return MessageEventBus.dispatch("message.tap", payload)
  }
}
