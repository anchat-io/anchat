package expo.modules.anchatntfy

import android.content.Context
import android.util.Log
import expo.modules.anchatnotify.NotificationShown
import org.json.JSONObject

/**
 * Composes the notification of a content-free wake.
 *
 * The server pushes ids only: `{"kind":"wake","v":1,
 * "type","t",...}`, the tag mapped to the account by [WakeDispatch] (no
 * wake names an account). The device names the conversation and the
 * people itself, from the notification directory ([WakeDirectory]) its own JS
 * keeps current, and posts through the same [MessageNotifications.post] every
 * message used, so the channels, the quiet flag, the tap routing and the
 * foreground suppression are unchanged.
 *
 * It never decrypts, so it never knows who wrote a message or what it says (the
 * wake carries no sender): a direct message is titled by the conversation (the
 * other person), a group message by the group. The body is decided by the
 * wake's TYPE alone. A directory that is missing or unreadable, or an id the
 * directory does not know, gives the named generic notification for that type,
 * and the log says which.
 *
 * Calls are not composed here: a ring is a topic wake (`ring`, `ring.end`)
 * that [WakeDispatch] hands to [CallNotifications], which opens it and owns the
 * ring (full-screen intent, Accept/Decline, cancel by callId), the caller named
 * from the same directory. `badge.sync` posts nothing: it takes down the notifications of
 * the chat it names. `prekeys_low` is [PrekeysLowWake].
 * `deposit` names nothing to compose from: [DepositWake] has the mailbox
 * pulled and opened, and what was opened is posted through [DepositWake.postMessage].
 */
object WakeComposer {
  private const val TAG = "AnchatWake"

  const val KIND = "wake"
  const val VERSION = 1

  const val TYPE_MESSAGE = "message.new"
  const val TYPE_MESSAGE_PINNED = "message.pinned"
  const val TYPE_MESSAGE_REQUEST = "message_request"
  const val TYPE_GROUP_INVITATION = "group_invitation"
  const val TYPE_JOIN_REQUEST = "join_request"
  const val TYPE_SPACE_STARTED = "space_started"
  // A call's ring and its end: topic wakes like `deposit`, `{t, r}` only. They never
  // reach the composer: [WakeDispatch] hands them to [CallNotifications.handleRingWake], which
  // maps the tag, opens the seal and rings. They replace the server's `call.invite`,
  // `group_call.invite`, `call.ended`, `call.answered` and `call.missed` wakes, which named the
  // caller and the account to the push providers.
  const val TYPE_RING = "ring"
  const val TYPE_RING_END = "ring.end"
  const val TYPE_BADGE_SYNC = "badge.sync"
  const val TYPE_PREKEYS_LOW = "prekeys_low"
  const val TYPE_SUBSCRIPTION = "subscription"
  const val TYPE_SECURITY_ALERT = "security_alert"
  // The device's mailbox is filling while it is not draining it. `{v, type, t}`;
  // the words are the device's own (modules/anchat-notify/wake-composition.json).
  const val TYPE_MAILBOX_FILLING = "mailbox.filling"
  // A reviewer's device is told reports are open, and nothing more.
  const val TYPE_REPORTS_PENDING = "reports_pending"
  // A `deposit` wake never reaches the composer: it names no account (only its
  // tag `t`), and [WakeDispatch] maps the tag and hands it to [DepositWake] before this runs.

  private const val KIND_DIRECT = "direct"
  private const val ROOM_SEPARATOR = " · "

  /**
   * Set by [DepositWake.postMessage] alone, for a message that mentions the account:
   * the opened row said so, and the mute was judged there already. It is honoured only
   * when [handle] is told the envelope was built from an opened mailbox row
   * (`fromOpenedRow`), never for a wake that came over the network, which carries no
   * such key and could not be believed if it did.
   */
  const val KEY_MENTION = "mention"

  /**
   * Who wrote the opened message (or made the pin), set by [DepositWake.postMessage] alone
   * and read only for an envelope built from an opened mailbox row (`fromOpenedRow`): a server
   * wake names no sender, and a key it carried could not be believed. Only a GROUP's text names
   * the sender (a DM's title is already the person), and only when the directory can name them.
   */
  const val KEY_SENDER = "senderUserId"

  /**
   * A request's requester or an invitation's inviter, and an invitation's group, by the names the
   * device knows (`depositNotifications.nameOwed`), set by [DepositWake.postMessage] alone and read
   * only for an envelope built from an opened row: a server wake carries no names. Absent when the
   * device knows none, and then the generic text stands: never a placeholder as if it were a name.
   */
  const val KEY_PERSON_NAME = "personName"
  const val KEY_GROUP_NAME = "groupName"

  /**
   * An opened message's or pin's names, set by [DepositWake.postMessage] alone and
   * read only for an envelope built from an opened row: [KEY_PERSON_NAME] the writer (a DM's
   * other person, its title), [KEY_GROUP_NAME] the group (present for every group's message,
   * never a DM's, so its presence says which), [KEY_ROOM_NAME] a room. Preferred over the
   * directory, which is rewritten 750 ms after the pull's commit and so cannot name a chat, a new
   * member, a rename or a room that pull laid in. What is absent falls back to the directory.
   */
  const val KEY_ROOM_NAME = "roomName"

  // The wording a type carries. None of it is a name: names come from the
  // directory, and where the directory has none the wording stands alone.
  private const val TEXT_NEW_MESSAGE = "New message"
  private const val TEXT_PINNED = "A message was pinned"
  // The iPhone extension's wording (`DepositTeller.messageFromSuffix` / `pinnedSuffix`): both
  // platforms read alike. "<name>: New message", "<name> pinned a message".
  private const val SUFFIX_MESSAGE_FROM = ": New message"
  private const val SUFFIX_PINNED_BY = " pinned a message"
  private const val TITLE_REQUEST = "Message request"
  private const val TEXT_REQUEST_NAMED = "wants to chat with you"
  private const val TEXT_REQUEST_ANONYMOUS = "New message request"
  private const val TITLE_INVITATION = "Group invitation"
  private const val TEXT_INVITED = "You were invited to this group"
  // An opened invitation's wording, as the iPhone extension words it (`DepositTeller.invitedSuffix`):
  // "<inviter> invited you to <group>", "<inviter> invited you to a group", "You were invited to <group>".
  private const val INVITED_YOU_TO = " invited you to "
  private const val A_GROUP = "a group"
  private const val YOU_WERE_INVITED_TO = "You were invited to "
  private const val TITLE_JOIN = "Join request"
  private const val TEXT_JOIN = "wants to join"
  private const val TEXT_JOIN_ANONYMOUS = "Someone wants to join"
  private const val TITLE_SPACE = "Space"
  private const val TEXT_SPACE = "A Space has started"
  private const val TITLE_SECURITY = "Security alert"
  private const val TEXT_SECURITY = "Open AnChat to review a security event on your account."
  private const val TITLE_FILLING = "AnChat"
  private const val TEXT_FILLING = "Messages are waiting for you. Open AnChat to receive them."
  private const val TITLE_REPORTS = "AnChat"
  private const val TEXT_REPORTS = "New report to review"
  private const val TEXT_SUMMARY_ONE = "1 new message"
  private const val TEXT_SUMMARY_MANY = " new messages"
  private const val PLAN_VIP = "VIP"
  private const val PLAN_PREMIUM = "Premium"

  /** What a wake becomes on screen. */
  internal data class Composed(
    val title: String,
    val text: String,
    val conversationId: String,
    val messageId: String,
    val roomConversationId: String,
    val notifType: String,
    val silent: Boolean,
  )

  /** The envelope when the ntfy body is a wake this build understands, else null. */
  fun parse(body: String): JSONObject? {
    if (!body.startsWith("{")) return null
    return try {
      val obj = JSONObject(body)
      if (obj.optString("kind") == KIND && obj.optInt("v", -1) == VERSION &&
        obj.optString("type").isNotBlank()
      ) obj else null
    } catch (_: org.json.JSONException) {
      null
    }
  }

  /**
   * Acts on a wake for [recipient]: the account its tag maps to on this phone ([WakeDispatch]),
   * or for an opened row the account [DepositWake.postMessage] was told. Never read from the
   * envelope. [activeUserId] is the account signed in on this device (the cross-account guard:
   * a wake for another account is not ours to show).
   */
  fun handle(
    ctx: Context,
    recipient: String,
    env: JSONObject,
    rawBody: String,
    ntfyId: String,
    appName: String,
    activeUserId: String?,
    rollingId: Int,
    fromOpenedRow: Boolean = false,
    onlyIfShown: Boolean = false,
  ) {
    val type = env.optString("type")
    if (recipient.isBlank()) {
      Log.w(TAG, "wake dropped: type=$type names no recipient")
      return
    }
    if (!activeUserId.isNullOrBlank() && recipient != activeUserId) {
      Log.i(TAG, "wake dropped: type=$type recipient=$recipient != active=$activeUserId (cross-account)")
      return
    }
    when (type) {
      TYPE_BADGE_SYNC -> handleBadge(ctx, env)
      else -> post(ctx, env, type, recipient, ntfyId, appName, activeUserId, rollingId, fromOpenedRow, onlyIfShown)
    }
  }

  /**
   * A chat was read on another device of the account (a public group or its room:
   * never a count, as the server cannot count a DM's or a private group's
   * unread). The wake names the read's position on the account's own feed,
   * and the app reads the chat there before it hands the wake here with `conversationId`
   * ([PositionWake], `postResolvedWake`). Its notifications go; every other chat's stay.
   * A wake that names no chat dismisses nothing.
   */
  private fun handleBadge(ctx: Context, env: JSONObject) {
    MessageNotifications.dismissConversationNotifications(
      ctx, env.optString("conversationId"), "badge.sync (read on another device)",
    )
  }

  private fun post(
    ctx: Context,
    env: JSONObject,
    type: String,
    recipient: String,
    ntfyId: String,
    appName: String,
    activeUserId: String?,
    rollingId: Int,
    fromOpenedRow: Boolean,
    onlyIfShown: Boolean,
  ) {
    val directory = WakeDirectory.loadForActive(ctx, recipient, activeUserId)
    val (composed, shown) = decide(ctx, env, type, directory, appName, fromOpenedRow) ?: return
    MessageNotifications.post(
      ctx, recipient, shown.title, shown.text, composed.conversationId, composed.messageId,
      composed.roomConversationId, composed.notifType, ntfyId, rollingId, composed.silent,
      onlyIfShown,
    )
  }

  /**
   * What a post of the wake shows: the composed notification (its tap, its chat, its sound) and
   * the text shown of it (the setting's); null when it shows nothing, said by name (unknown or
   * missing ids, muted, the chat on screen).
   */
  private fun decide(
    ctx: Context,
    env: JSONObject,
    type: String,
    directory: WakeDirectory?,
    appName: String,
    fromOpenedRow: Boolean,
  ): Pair<Composed, Composed>? {
    val composed = compose(env, type, directory, appName, fromOpenedRow)
    if (composed == null) {
      Log.w(TAG, "wake dropped: type=$type is unknown or lacks the ids it needs")
      return null
    }
    // A muted conversation never rings from a wake (the server no
    // longer reads mutes, so this is a place that can honour one). WHICH PATH
    // DECIDES:
    //  - a PUBLIC group's `message.new` (the server still wakes it, naming ids):
    //    this check is the whole decision, and a mention does not bypass it, because
    //    deciding a mention needs the message opened, which a wake does not do;
    //  - a DM or PRIVATE group message (a `deposit` wake: the device pulled and opened
    //    it): `depositNotifications.ts` judged the mute AND the mention against the
    //    opened row before [DepositWake.postMessage] came here, as `main` decided them
    //    on the server. This check then only repeats the mute for a message that is not
    //    a mention, and a mention (the flag [DepositWake] sets) skips it: it is the one
    //    message a muted group lets through.
    // With NO directory (signed out, or not opened yet) no mute is known and the
    // notification stays the generic one, which names nothing.
    val kind = composed.notifType
    // MUTATION: the flag ignored — a mention in a muted group is dropped here, after JS
    // decided it rings.
    val mention = fromOpenedRow && env.optBoolean(KEY_MENTION, false)
    if (!mention && (kind == TYPE_MESSAGE || kind == TYPE_MESSAGE_PINNED) && directory != null &&
      directory.isMuted(composed.conversationId, composed.roomConversationId, System.currentTimeMillis())
    ) {
      Log.i(TAG, "wake muted: not posted: type=$type")
      return null
    }
    if (isViewing(composed)) {
      Log.i(TAG, "wake suppressed: viewing ${composed.conversationId} in foreground")
      return null
    }
    // "Show in notifications": with "Nothing" the title is the app's name and the text the
    // type's generic line, whatever the directory or an opened row named. The mute, the tap and
    // the quiet decision above stay the composed ones: only what is SHOWN changes.
    // MUTATION: the setting not read — "Nothing" still shows a name.
    val shown = if (NotificationShown.namesShown(ctx) || type == TYPE_SUBSCRIPTION) composed else hidden(composed, appName)
    Log.i(TAG, "wake composed: type=$type directory=${directory != null} silent=${composed.silent} names=${shown === composed}")
    return composed to shown
  }

  /** What [postFeedWakes] did, by count: never an id. */
  data class FeedPosted(val posted: Int, val summarized: Int, val held: Int)

  /**
   * The public groups' messages of the account's feed, caught up from the last position this
   * phone told to the wake's own. An FCM collapse key is the wake's
   * type, so a sleeping phone is handed ONE `message.new` of many; the app reads the feed between
   * the last position told and the wake's (`catchUpFeed`, wakePosition.ts) and hands every message
   * here, oldest first, each with its ids and its own position `p`. Each is judged as a server
   * wake (the directory's names, the mute, the chat on screen, the setting); of those shown, the
   * newest [max] are posted, each as its own notification keyed by its position (a wake posted
   * twice replaces itself), and the rest are one summary ("N new messages", naming nobody).
   */
  fun postFeedWakes(
    ctx: Context,
    recipient: String,
    wakes: List<JSONObject>,
    appName: String,
    activeUserId: String?,
    max: Int,
  ): FeedPosted {
    require(max >= 1) { "postFeedWakes: max $max" }
    if (!activeUserId.isNullOrBlank() && recipient != activeUserId) {
      Log.i(TAG, "feed wakes dropped: recipient=$recipient != active=$activeUserId (cross-account)")
      return FeedPosted(0, 0, wakes.size)
    }
    val directory = WakeDirectory.loadForActive(ctx, recipient, activeUserId)
    val shown = ArrayList<Triple<JSONObject, Composed, Composed>>()
    for (env in wakes) {
      val type = env.optString("type")
      require(type == TYPE_MESSAGE) { "postFeedWakes: a $type wake is no feed message" }
      val p = env.optLong(PositionWake.KEY_POSITION, 0L)
      require(p >= 1L) { "postFeedWakes: a wake with no position" }
      val decided = decide(ctx, env, type, directory, appName, fromOpenedRow = false) ?: continue
      shown.add(Triple(env, decided.first, decided.second))
    }
    val summarized = maxOf(0, shown.size - max)
    if (summarized > 0) {
      // MUTATION: every caught-up message posted — a phone back from a day asleep posts hundreds.
      MessageNotifications.post(
        ctx, recipient, appName, summaryText(summarized), "", "", "", TYPE_MESSAGE,
        "feed-summary:$recipient", 0, true,
      )
    }
    for ((env, composed, text) in shown.drop(summarized)) {
      val key = "feed:$recipient:${env.optLong(PositionWake.KEY_POSITION)}"
      MessageNotifications.post(
        ctx, recipient, text.title, text.text, composed.conversationId, composed.messageId,
        composed.roomConversationId, composed.notifType, key, 0, composed.silent,
      )
    }
    val posted = shown.size - summarized
    Log.i(TAG, "feed wakes: given=${wakes.size} posted=$posted summarized=$summarized held=${wakes.size - shown.size}")
    return FeedPosted(posted, summarized, wakes.size - shown.size)
  }

  /** The summary of the caught-up messages not posted one by one: it names nobody. */
  internal fun summaryText(n: Int): String = if (n == 1) TEXT_SUMMARY_ONE else "$n$TEXT_SUMMARY_MANY"

  /**
   * What a notification shows with "Show in notifications: Nothing": the app's name and the
   * type's generic line, no name, no group.
   */
  internal fun hidden(c: Composed, appName: String): Composed = c.copy(title = appName, text = genericText(c.notifType))

  /** The type's generic line: what it says when it names nobody (wake-composition.json's genericText). */
  internal fun genericText(type: String): String = when (type) {
    TYPE_MESSAGE -> TEXT_NEW_MESSAGE
    TYPE_MESSAGE_PINNED -> TEXT_PINNED
    TYPE_MESSAGE_REQUEST -> TEXT_REQUEST_ANONYMOUS
    TYPE_GROUP_INVITATION -> TEXT_INVITED
    TYPE_JOIN_REQUEST -> TEXT_JOIN_ANONYMOUS
    TYPE_SPACE_STARTED -> TEXT_SPACE
    TYPE_SECURITY_ALERT -> TEXT_SECURITY
    TYPE_MAILBOX_FILLING -> TEXT_FILLING
    TYPE_REPORTS_PENDING -> TEXT_REPORTS
    else -> TEXT_NEW_MESSAGE
  }

  /** The user is looking at this conversation in the foreground: it already arrives live. */
  private fun isViewing(c: Composed): Boolean =
    c.notifType == TYPE_MESSAGE && WakeDispatch.appForeground &&
      c.conversationId.isNotBlank() && c.conversationId == WakeDispatch.activeConversationId

  /** The notification for [type], or null for a type this build does not know or a wake missing its ids. */
  internal fun compose(
    env: JSONObject,
    type: String,
    dir: WakeDirectory?,
    appName: String,
    fromOpenedRow: Boolean = false,
  ): Composed? {
    val conv = env.optString("conversationId")
    // The directory's title for the wake's conversation: the group, or for a
    // DIRECT conversation (a message request) the other person.
    val convTitle = dir?.conversation(conv)?.title
    // An opened request or invitation is named from the names JS read at the post, never from the
    // directory: the directory is rewritten after the pull that laid it in, and a DIRECT entry's
    // title can be a placeholder ("User") that reads as a name.
    val opened = fromOpenedRow && (type == TYPE_MESSAGE_REQUEST || type == TYPE_GROUP_INVITATION)
    if (dir != null && conv.isNotBlank() && convTitle == null && type != TYPE_SUBSCRIPTION && !opened) {
      Log.w(TAG, "type=$type: the directory has no entry for the conversation: generic title")
    }
    // `silent` is the server's call for every composed type: the rest of
    // a burst in one conversation shows without a sound.
    val silent = env.optBoolean("silent", false)
    fun routed(title: String, text: String) = Composed(
      title, text, conv, env.optString("messageId"), env.optString("roomConversationId"), type, silent,
    )
    if (opened) return composeOpenedAsk(env, type, silent)
    return when (type) {
      // No wake names a conversation. The ids are what the app read at the wake's
      // position (`PositionWake` → JS → `postResolvedWake`); a wake whose item was not read has
      // none, and is the generic message (the app's name, "New message"), said by name, never
      // dropped. MUTATION: dropped as before — a public group's message the phone could not read
      // the position of is never told.
      TYPE_MESSAGE, TYPE_MESSAGE_PINNED -> {
        if (conv.isBlank()) Log.w(TAG, "type=$type: no item was read at the wake's position: generic wording")
        composeMessage(env, type, dir, appName, silent, fromOpenedRow)
      }
      TYPE_MESSAGE_REQUEST ->
        routed(convTitle ?: TITLE_REQUEST, if (convTitle != null) TEXT_REQUEST_NAMED else TEXT_REQUEST_ANONYMOUS)
      TYPE_GROUP_INVITATION -> routed(convTitle ?: TITLE_INVITATION, TEXT_INVITED)
      TYPE_JOIN_REQUEST -> {
        val asker = dir?.participantName(env.optString("participantId"))
        if (dir != null && asker == null) {
          Log.w(TAG, "join_request: the directory does not know who asked: generic text")
        }
        routed(convTitle ?: TITLE_JOIN, if (asker != null) "$asker $TEXT_JOIN" else TEXT_JOIN_ANONYMOUS)
      }
      TYPE_SPACE_STARTED -> routed(convTitle ?: TITLE_SPACE, TEXT_SPACE)
      TYPE_SECURITY_ALERT -> Composed(TITLE_SECURITY, TEXT_SECURITY, "", "", "", type, silent)
      TYPE_MAILBOX_FILLING -> Composed(TITLE_FILLING, TEXT_FILLING, "", "", "", type, silent)
      TYPE_REPORTS_PENDING -> Composed(TITLE_REPORTS, TEXT_REPORTS, "", "", "", type, silent)
      TYPE_SUBSCRIPTION -> composeSubscription(env, appName, silent)
      else -> null
    }
  }

  /**
   * An opened DM request or private group invitation, named by what the device knows
   * ([KEY_PERSON_NAME], [KEY_GROUP_NAME]); what it does not know is left out, and with nothing
   * known the generic wording stands. Logged by which names were known, never the names.
   */
  internal fun composeOpenedAsk(env: JSONObject, type: String, silent: Boolean): Composed {
    val person = env.optString(KEY_PERSON_NAME).ifBlank { null }
    val group = env.optString(KEY_GROUP_NAME).ifBlank { null }
    Log.i(TAG, "type=$type from an opened row: person named=${person != null} group named=${group != null}")
    val (title, text) = if (type == TYPE_MESSAGE_REQUEST) {
      if (person != null) person to TEXT_REQUEST_NAMED else TITLE_REQUEST to TEXT_REQUEST_ANONYMOUS
    } else {
      TITLE_INVITATION to when {
        person != null -> person + INVITED_YOU_TO + (group ?: A_GROUP)
        group != null -> YOU_WERE_INVITED_TO + group
        else -> TEXT_INVITED
      }
    }
    return Composed(
      title, text, env.optString("conversationId"), "", "", type, silent,
    )
  }

  private fun composeMessage(
    env: JSONObject,
    type: String,
    dir: WakeDirectory?,
    appName: String,
    silent: Boolean,
    fromOpenedRow: Boolean,
  ): Composed {
    val conv = env.optString("conversationId")
    val room = env.optString("roomConversationId")
    val entry = dir?.conversation(conv)
    // The names the opened rows gave, honoured only for an envelope built from one.
    fun opened(key: String): String? = if (fromOpenedRow) env.optString(key).ifBlank { null } else null
    val openedGroup = opened(KEY_GROUP_NAME)
    val openedRoom = opened(KEY_ROOM_NAME)
    val openedPerson = opened(KEY_PERSON_NAME)
    // An opened group's message always names its group, a DM's never does: that is the kind,
    // known even for a chat the directory does not hold yet. A server wake goes by the directory.
    val direct = if (fromOpenedRow) openedGroup == null else entry?.kind == KIND_DIRECT
    val groupTitle = openedGroup ?: entry?.title
    val roomTitle = openedRoom ?: dir?.conversation(room)?.title
    if (dir != null && room.isNotBlank() && roomTitle == null) {
      Log.w(TAG, "type=$type: the directory has no entry for the room and no opened row named it: the group's title alone")
    }
    if (fromOpenedRow) {
      // Which names the opened rows gave, never the names.
      Log.i(TAG, "type=$type from an opened row: group named=${openedGroup != null} room named=${openedRoom != null} person named=${openedPerson != null}")
    }
    // A direct conversation is titled by the other person; a group by its name, a room beside
    // it by the room's. MUTATION: the directory read first — the first message of a chat (or of a
    // renamed group, a new room) the same pull laid in is titled "AnChat" or by the old name.
    val title = when {
      direct -> openedPerson ?: entry?.title ?: appName
      groupTitle == null -> appName
      roomTitle != null -> groupTitle + ROOM_SEPARATOR + roomTitle
      else -> groupTitle
    }
    // A GROUP's message names who wrote it when the opened row said (a server wake names no
    // sender): "<name>: New message", "<name> pinned a message". A DM stays as it is (its title
    // is the person); an unknown sender keeps the plain text. Never the message's content.
    // MUTATION: the directory alone — a new member's first message reads "New message".
    val sender = if (fromOpenedRow && !direct) {
      openedPerson ?: dir?.userName(env.optString(KEY_SENDER))
    } else null
    val pinned = type == TYPE_MESSAGE_PINNED
    val text = when {
      sender != null && pinned -> sender + SUFFIX_PINNED_BY
      sender != null -> sender + SUFFIX_MESSAGE_FROM
      pinned -> TEXT_PINNED
      else -> TEXT_NEW_MESSAGE
    }
    return Composed(title, text, conv, env.optString("messageId"), room, type, silent)
  }

  /**
   * The wording of a subscription event; the tier names the plan. The wake carries
   * no date, so a reminder says it is ending soon rather than in how many days.
   */
  private fun composeSubscription(env: JSONObject, appName: String, silent: Boolean): Composed {
    val tier = env.optString("tier").uppercase()
    if (tier != "VIP" && tier != "PREMIUM") {
      Log.w(TAG, "subscription wake with a tier this build does not know: showing the Premium wording")
    }
    val plan = if (tier == "VIP") PLAN_VIP else PLAN_PREMIUM
    val (title, text) = when (env.optString("event")) {
      "activated" -> "Welcome to $plan" to "Your $plan features are now unlocked."
      "reactivated" -> "$plan reactivated" to "Welcome back — your $plan features are unlocked again."
      "renewed" -> "$plan renewed" to "Your $plan has been extended."
      "expiring" -> "$plan ending soon" to "Your $plan is about to expire — renew to keep your features."
      "expired" -> "$plan expired" to "Your $plan has expired — renew to restore your features."
      else -> {
        Log.w(TAG, "subscription wake with an event this build does not know: ${env.optString("event")}")
        appName to "Your subscription changed."
      }
    }
    return Composed(title, text, "", "", "", TYPE_SUBSCRIPTION, silent)
  }
}
