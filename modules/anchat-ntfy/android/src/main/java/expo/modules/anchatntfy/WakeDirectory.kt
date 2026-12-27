package expo.modules.anchatntfy

import android.content.Context
import android.util.Log
import android.util.Base64
import expo.modules.anchatnotify.NotificationDirectoryStore
import expo.modules.anchatnotify.RingSeal
import org.json.JSONObject

/**
 * The account's notification directory as the composer reads it:
 * conversationId -> {kind, title, parentGroupId?, mutedUntil?}, userId -> display name and
 * participantId -> userId for a request not yet accepted,
 * written by the app's JS from the local database (`NotificationDirectoryWriter`)
 * and sealed at rest by [NotificationDirectoryStore].
 *
 * The composer NEVER decrypts a message and never invents a name: every title it
 * shows comes from here, and the names in here are the ones the UI draws
 * (`peerDisplayName`, privacy placeholders included).
 *
 * A directory that is missing or does not open is a FACT, not an empty
 * directory: [load] says which in the log and returns null, and the composer
 * shows its named generic notification.
 */
internal class WakeDirectory private constructor(
  private val conversations: Map<String, Conversation>,
  private val users: Map<String, String>,
  private val pendingParticipants: Map<String, String>,
  /** The keys a ring push is opened with (FORMAT.md `ringKeys`); empty when none. */
  val ringKeys: List<RingSeal.Key> = emptyList(),
  /** This device's mailbox for the account, which a ring's seal binds; null when none is named. */
  val ringMailboxId: String? = null,
) {
  /**
   * [muted] says whether the account muted the conversation at all; [mutedUntil]
   * is then the end of a timed mute, or null for a mute for ever (the file's
   * `mutedUntil`: absent, null, or an ISO instant).
   */
  data class Conversation(
    val kind: String,
    val title: String,
    val parentGroupId: String?,
    val muted: Boolean = false,
    val mutedUntil: String? = null,
  )

  fun conversation(id: String): Conversation? = if (id.isBlank()) null else conversations[id]

  /**
   * Whether a wake for [conversationId] (and, for a room, [roomConversationId])
   * is muted at [now] (epoch ms). The server's own rule before muting moved
   * here: a mute counts while it is for ever or its instant is ahead; an expired
   * one is not a mute; and a ROOM is muted when the room or its PARENT GROUP is.
   * A wake names a room's group in [conversationId], so the group's own mute is
   * the first case; the room entry's `parentGroupId` covers a directory entry
   * that names the room by itself.
   */
  fun isMuted(conversationId: String, roomConversationId: String, now: Long): Boolean {
    for (id in listOf(conversationId, roomConversationId)) {
      val entry = conversation(id) ?: continue
      if (mutedAt(entry, now)) return true
      val parent = entry.parentGroupId?.let { conversation(it) }
      if (parent != null && mutedAt(parent, now)) return true
    }
    return false
  }

  private fun mutedAt(c: Conversation, now: Long): Boolean {
    if (!c.muted) return false
    val until = c.mutedUntil ?: return true
    val end = try {
      java.time.Instant.parse(until).toEpochMilli()
    } catch (e: java.time.format.DateTimeParseException) {
      // The account muted it and the end cannot be read: staying silent is the
      // reading that honours the mute; saying so keeps it from being a guess.
      Log.w(TAG, "a mute's end is not an instant: treated as muted")
      return true
    }
    return end > now
  }

  fun userName(id: String): String? = if (id.isBlank()) null else users[id]

  /** The name of whoever [participantId] (a request to join) belongs to. */
  fun participantName(participantId: String): String? =
    pendingParticipants[participantId]?.let { userName(it) }

  companion object {
    private const val TAG = "AnchatWakeDirectory"

    /** The directory format this build reads (`v` of the file). */
    private const val SUPPORTED_VERSION = 1

    /**
     * The directory of [recipient] for a composer, or null (and the reason in the
     * log) when it must not be opened: with NO active account on this device the
     * directory is never loaded, so a signed-out phone composes only the generic
     * text; with one, a wake for another account is dropped by the caller's guard
     * before it gets here, and a mismatch is refused here too.
     */
    fun loadForActive(ctx: Context, recipient: String, activeUserId: String?): WakeDirectory? {
      if (activeUserId.isNullOrBlank()) {
        Log.i(TAG, "no active account on this device: the directory is not opened")
        return null
      }
      if (recipient != activeUserId) {
        Log.w(TAG, "recipient is not the active account: the directory is not opened")
        return null
      }
      return load(ctx, recipient)
    }

    /** The account's directory, or null (and the reason in the log). */
    fun load(ctx: Context, accountId: String): WakeDirectory? {
      val json = try {
        NotificationDirectoryStore.read(ctx, accountId)
      } catch (e: NotificationDirectoryStore.DirectoryUnreadableException) {
        Log.w(TAG, "directory unreadable: ${e.javaClass.simpleName}")
        return null
      }
      if (json == null) {
        Log.w(TAG, "no directory written for this account yet")
        return null
      }
      return parse(json)
    }

    private fun parse(json: String): WakeDirectory? {
      val root = try {
        JSONObject(json)
      } catch (e: org.json.JSONException) {
        Log.w(TAG, "directory is not JSON: ${e.javaClass.simpleName}")
        return null
      }
      if (root.optInt("v", -1) != SUPPORTED_VERSION) {
        Log.w(TAG, "directory version ${root.optInt("v", -1)} is not ${SUPPORTED_VERSION}")
        return null
      }
      val convs = HashMap<String, Conversation>()
      val convObj = root.optJSONObject("conversations") ?: JSONObject()
      for (id in convObj.keys()) {
        val c = convObj.getJSONObject(id)
        // `mutedUntil`: absent = not muted, JSON null = for ever, a string = until.
        val muted = c.has("mutedUntil")
        convs[id] = Conversation(
          c.getString("kind"),
          c.getString("title"),
          c.optString("parentGroupId").ifBlank { null },
          muted,
          if (muted && !c.isNull("mutedUntil")) c.getString("mutedUntil") else null,
        )
      }
      val names = HashMap<String, String>()
      val userObj = root.optJSONObject("users") ?: JSONObject()
      for (id in userObj.keys()) names[id] = userObj.getString(id)
      val pending = HashMap<String, String>()
      val pendingObj = root.optJSONObject("pendingParticipants") ?: JSONObject()
      for (id in pendingObj.keys()) pending[id] = pendingObj.getString(id)
      val ringKeys = ringKeysOf(root) ?: return null
      val ringMailbox = if (root.has("ringMailboxId")) {
        val id = root.optString("ringMailboxId")
        if (!MAILBOX_ID.matches(id)) {
          Log.w(TAG, "directory is malformed: ringMailboxId is not 32 lowercase hex")
          return null
        }
        id
      } else null
      return WakeDirectory(convs, names, pending, ringKeys, ringMailbox)
    }

    private val MAILBOX_ID = Regex("^[0-9a-f]{32}$")

    /**
     * `ringKeys`: optional (a file written before it has none, and no ring opens by name);
     * one that is present and malformed makes the directory unreadable, never an empty list.
     */
    private fun ringKeysOf(root: JSONObject): List<RingSeal.Key>? {
      val list = root.optJSONArray("ringKeys") ?: return if (root.has("ringKeys")) {
        Log.w(TAG, "directory is malformed: ringKeys is not a list")
        null
      } else emptyList()
      val out = ArrayList<RingSeal.Key>(list.length())
      for (i in 0 until list.length()) {
        val entry = list.optJSONObject(i)
        val peer = entry?.optString("peer_user_id").orEmpty()
        val key = try {
          Base64.decode(entry?.optString("key").orEmpty(), Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
          null
        }
        val generation = entry?.optInt("generation", -1) ?: -1
        if (peer.isEmpty() || key == null || key.size != 32 || generation < 0) {
          Log.w(TAG, "directory is malformed: a ring key lacks its peer, a 32-byte key or a generation")
          return null
        }
        out.add(RingSeal.Key(peer, key, generation))
      }
      return out
    }
  }
}
