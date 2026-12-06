package expo.modules.anchatntfy

import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * The server's `deposit` wake on the Android (ntfy) leg:
 * something landed in one of the account's
 * mailboxes. Every deposit push is the same and names nothing — no sender,
 * no conversation, no kind — so nothing can be composed from it natively:
 * the device pulls its mailbox, opens what came and composes from THAT. A
 * muted chat, a request's control, a receipt shows nothing.
 *
 * Chosen by where the app is, never by whether its JavaScript is alive:
 *
 *  - the app is in FRONT and listening ([DepositWakeBus]): the wake is an event,
 *    and the running account stack pulls its mailbox;
 *  - the app is in FRONT with no listener: its stack is being built or torn down
 *    and pulls on its own connect and foreground — said, not dropped silently;
 *  - the app is NOT in front, whether its JavaScript is alive or not:
 *    [AnchatMailboxTaskService] starts the headless task `AnchatMailboxDeposit`.
 *    With no app in the process it builds the account's stack, pulls, posts what
 *    it owes ([postMessage]) and tears the stack down; beside a live stack it
 *    pulls through that stack.
 *
 * Why a live listener is not enough behind (Pixel): React
 * Native stops JS timers while the host is paused and no headless task runs. The
 * socket's keepalive and reconnect are timers, so a minute after the app went
 * behind the socket was closed and stayed closed; the wake reached the listener,
 * the pull waited for a connection nothing would open, and the request was told
 * only when the app was opened. A headless task keeps the timers running for as
 * long as it lasts.
 */
object DepositWake {
  const val TAG = "AnchatDepositWake"

  const val TYPE = "deposit"

  /** The server's quiet wake of a deposit (`oramahost.WakeKeyBackground`): pull, show nothing. */
  const val KEY_BACKGROUND = "background"

  /**
   * What [postMessage] is told it posts: a new message, a message that mentions the
   * account, a DM request, a private group's invitation, a pinned message.
   */
  const val KIND_MESSAGE = "message"
  const val KIND_MENTION = "mention"
  const val KIND_REQUEST = "request"
  const val KIND_INVITATION = "invitation"
  const val KIND_PIN = "pin"

  /** The task's name in AppRegistry (registerHeadlessTask, the app's entry file). */
  const val TASK_NAME = "AnchatMailboxDeposit"

  /**
   * How long Android lets the task hold the process before it ends it regardless:
   * the budget Android gives a headless task. The JS side spends 45 s of it on the
   * pull (HEADLESS_PULL_BUDGET_MS), so the stack's 10 s shutdown still fits.
   */
  const val TASK_TIMEOUT_MS = 60_000L

  const val EXTRA_USER_ID = "anchat_deposit_user_id"

  /** The notifications this posts from JS: their own rolling ids, apart from the stream's. */
  private val seq = AtomicInteger(500_000)

  /**
   * Act on a wake for [userId]: the account its tag maps to on this phone (the wake
   * names none; [WakeDispatch] maps it), or the signed-in account a stream's catch-up pulls for.
   * [background] is the server's quiet wake. [activeUserId] is the account signed in on this
   * device, for the cross-account guard every wake has: a wake for another account is not ours.
   * True when the headless task was requested (the wake's timeline stays open for it).
   */
  fun handle(ctx: Context, userId: String, background: Boolean, activeUserId: String?): Boolean {
    if (userId.isBlank()) {
      Log.w(TAG, "wake dropped: it names no account")
      return false
    }
    if (!activeUserId.isNullOrBlank() && userId != activeUserId) {
      Log.i(TAG, "wake dropped: recipient=$userId != active=$activeUserId (cross-account)")
      return false
    }
    val payload = JSONObject().put("user_id", userId).toString()
    // A `background` wake (a read on another device of the account) is pulled like
    // any other: the pull applies the read and takes that chat's notifications down,
    // and nothing is posted for the wake itself (nothing is ever posted here).
    if (AppVisibility.visible) {
      if (DepositWakeBus.dispatch(payload)) {
        Log.i(TAG, "wake handed to the app in front background=$background")
      } else {
        Log.w(TAG, "wake not acted on: the app is in front with no listener; its own connect/foreground pull covers it")
      }
      return false
    }
    val intent = Intent(ctx, AnchatMailboxTaskService::class.java).putExtra(EXTRA_USER_ID, userId)
    try {
      ctx.startService(intent)
      Log.i(TAG, "wake: the app is not in front (js listening=${DepositWakeBus.listener != null}), headless task requested background=$background")
      return true
    } catch (e: Exception) {
      // Android refused to start it (background-start limits): the mailbox is
      // pulled at the next launch or connect — said, not swallowed.
      Log.e(TAG, "wake: headless task could not be started: ${e.message}")
      return false
    }
  }

  /**
   * Post the notification of a message the JS side opened from the mailbox, the
   * way a `message.new` wake is composed (names from the notification directory,
   * the channels, the quiet flag, the tap route, the foreground suppression): the
   * JS decides WHICH messages are owed a notification (not muted, not its own,
   * and for a private group the mute AND the mention, both judged against the
   * opened row: `depositNotifications.ts`), the composer decides how it reads.
   * Never the message's text. [kind] is [KIND_MESSAGE]; [KIND_MENTION] (a message
   * that mentions the account, composed as a message but marked `mention`, which
   * skips [WakeComposer]'s mute check: JS already judged that mute, and a muted
   * group's mention is the one message a mute lets through, as on `main`);
   * [KIND_REQUEST] (a DM request carries no message: [messageId] is empty and it is
   * composed as one); [KIND_INVITATION] (a private group's invitation, no message
   * either, composed as `group_invitation`); or [KIND_PIN] (a pinned message,
   * composed as `message.pinned`, as `main` did). Any other kind is a defect and
   * throws. [roomConversationId] is the room's conversation when the message is a room's
   * ([conversationId] is then its group), else empty. [senderUserId] is who wrote the message
   * (or made the pin), who asked (a request) or who invited (an invitation), empty when none: a
   * GROUP's message names its writer. [personName] and [groupName] are a request's or an
   * invitation's names as the JS read them from the database at this post, empty when the device
   * knows none (the composer then says the generic text): the directory is rewritten after the
   * pull's commit, so it cannot name a request that pull just laid in. For a
   * message or a pin the same holds: [personName] is the writer's (a DM's other
   * person, its title), [groupName] the group's (given for every group's message, never a DM's)
   * and [roomName] a room's, each empty when unknown; the composer prefers them to the directory,
   * which cannot name a chat, a new member, a rename or a room the same pull laid in.
   * [update] posts again IN PLACE, only while the earlier one is still shown, and quietly: the
   * person's name landed after the first post.
   *
   * THE FLAG IS BUILT HERE FROM THE KIND JS PASSED, and honoured only for an envelope
   * built here (`fromOpenedRow`): a server wake (a public group's `message.new`) never
   * skips the mute, and nothing a peer's deposit says reaches this envelope.
   */
  fun postMessage(
    ctx: Context,
    recipientUserId: String,
    conversationId: String,
    messageId: String,
    kind: String,
    roomConversationId: String,
    senderUserId: String,
    personName: String,
    groupName: String,
    roomName: String,
    update: Boolean,
  ) {
    val request = kind == KIND_REQUEST
    val invitation = kind == KIND_INVITATION
    val pin = kind == KIND_PIN
    val mention = kind == KIND_MENTION
    require(request || invitation || pin || mention || kind == KIND_MESSAGE) {
      "postMessage: unknown kind '$kind'"
    }
    // A request and an invitation carry no message: the chat is the thing told of.
    val noMessage = request || invitation
    val type = when {
      request -> WakeComposer.TYPE_MESSAGE_REQUEST
      invitation -> WakeComposer.TYPE_GROUP_INVITATION
      pin -> WakeComposer.TYPE_MESSAGE_PINNED
      else -> WakeComposer.TYPE_MESSAGE
    }
    val env = JSONObject()
      .put("kind", WakeComposer.KIND)
      .put("v", WakeComposer.VERSION)
      .put("type", type)
      .put("conversationId", conversationId)
    if (!noMessage) env.put("messageId", messageId)
    // A room's message is told as a server wake told it (`main`): the GROUP is the conversation
    // and the room beside it, so the composer titles it "Group · Room", routes the tap to the room
    // and mutes it by its group. Empty for a DM and for a message of the group itself.
    if (roomConversationId.isNotEmpty()) env.put("roomConversationId", roomConversationId)
    if (mention) env.put(WakeComposer.KEY_MENTION, true)
    // Who wrote the opened message (or made the pin), who asked, who invited: the composer names a
    // message's writer in a group. Put on the envelope here alone, where the row was opened.
    if (senderUserId.isNotEmpty()) env.put(WakeComposer.KEY_SENDER, senderUserId)
    // A request's or an invitation's names, read by JS from the database at this post: honoured
    // by the composer for those two types, and only for an envelope built here.
    if (noMessage && personName.isNotEmpty()) env.put(WakeComposer.KEY_PERSON_NAME, personName)
    if (invitation && groupName.isNotEmpty()) env.put(WakeComposer.KEY_GROUP_NAME, groupName)
    // A message's or a pin's names too: the writer, the group and the room, read from the
    // opened rows; honoured only for an envelope built here.
    if (!noMessage && personName.isNotEmpty()) env.put(WakeComposer.KEY_PERSON_NAME, personName)
    if (!noMessage && groupName.isNotEmpty()) env.put(WakeComposer.KEY_GROUP_NAME, groupName)
    if (!noMessage && roomName.isNotEmpty()) env.put(WakeComposer.KEY_ROOM_NAME, roomName)
    // The wake names no burst, so the quiet follow-up is this device's call: a chat
    // that sounded within the last minute shows the next one without a sound. An update
    // in place (a name that landed) never sounds: the person was already told.
    env.put("silent", update || MessageNotifications.soundedRecently(conversationId))
    WakeComposer.handle(
      ctx,
      // The account JS opened the row for: passed beside the envelope, never put in it.
      recipientUserId,
      env,
      env.toString(),
      // The notification's id: the message's, the request's or invitation's chat, or
      // the pin's own (never the message's: a pin must not replace the notification
      // of its message).
      if (request) "request:$conversationId"
      else if (invitation) "invitation:$conversationId"
      else if (pin) "$messageId:pin"
      else messageId,
      WakeDispatch.appName(ctx),
      WakeDispatch.activeUser(ctx),
      seq.incrementAndGet(),
      fromOpenedRow = true,
      onlyIfShown = update,
    )
  }
}
