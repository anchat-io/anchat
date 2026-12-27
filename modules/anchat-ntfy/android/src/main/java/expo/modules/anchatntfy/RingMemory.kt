package expo.modules.anchatntfy

import android.content.Context
import org.json.JSONObject

/**
 * What this phone remembers of a 1:1 ring across a process restart, for the
 * ring window and no longer:
 *
 *  - RINGING: the caller of each ring this phone posted, by ring. A `ring.end` ends a ring only
 *    when its seal names that ring AND that caller (or is the account's own word); kept in memory
 *    only, a restart between the ring and its end left the ring ringing.
 *  - ENDED BEFORE ITS RING: a `ring.end` that found no ring (it arrived first, or after a restart
 *    that lost the ring's record): the ring and the caller its seal named ("" for the account's
 *    own word). The ring, when it comes inside the window from that caller, never rings.
 *
 * A ring is a 1:1 call's id, or a group call's id AND its invitation (`ringId`): a
 * group call keeps its id across re-invitations, and an end of one invitation must never silence
 * the next. The same key as the iPhone's JS (`ringMemoryKey`, callKitRing.ts).
 *
 * One sealed record (`ring-memory`, [PhoneRecords]): read from memory after the process's first
 * read, written behind every change (`setBehind`: a ring is never held up by its own record), and
 * gone 90 seconds after its last write. Entries carry their time and are pruned on every read and
 * write; an empty memory deletes the record. A ring is opened only after the first unlock. Nothing
 * here is logged.
 */
internal object RingMemory {
  private const val RINGING = "ringing:"
  private const val ENDED = "ended:"
  /** The ring window and its slack (CallNotifications' CANCELLED_TTL_MS). */
  const val KEEP_MS = 90_000L

  /** The record's fields: `{"v":1,"rings":{<key>:{"by":<caller>,"at":<ms>}}}`. */
  const val KEY_BY = "by"
  const val KEY_AT = "at"
  private const val KEY_RINGS = "rings"

  private val lock = Any()

  /** The record's text for [rings] (a ring's key → its caller and time). */
  fun record(rings: JSONObject): String = JSONObject().put("v", 1).put(KEY_RINGS, rings).toString()

  /** The entries inside the window, the rest dropped. */
  private fun load(ctx: Context, now: Long): JSONObject {
    val text = PhoneRecords.ringMemory(ctx).get() ?: return JSONObject()
    val all = try {
      JSONObject(text).optJSONObject(KEY_RINGS)
    } catch (_: Exception) {
      null
    } ?: return JSONObject()
    val kept = JSONObject()
    for (k in all.keys()) {
      val e = all.optJSONObject(k) ?: continue
      val at = e.optLong(KEY_AT, 0L)
      if (now - at > KEEP_MS || at - now > KEEP_MS) continue
      kept.put(k, e)
    }
    return kept
  }

  /** The memory becomes [rings]; none left, the record goes. Behind: the caller never waits on it. */
  private fun store(ctx: Context, rings: JSONObject) {
    // MUTATION: written with `set` — a ring posted on the main thread waits for its own seal.
    PhoneRecords.ringMemory(ctx).setBehind(if (rings.length() == 0) null else record(rings))
  }

  private fun put(ctx: Context, key: String, caller: String) = synchronized(lock) {
    val now = System.currentTimeMillis()
    val rings = load(ctx, now)
    rings.put(key, JSONObject().put(KEY_BY, caller).put(KEY_AT, now))
    store(ctx, rings)
  }

  private fun read(ctx: Context, key: String): String? = synchronized(lock) {
    load(ctx, System.currentTimeMillis()).optJSONObject(key)?.optString(KEY_BY)
  }

  /** A ring's key: the call id of a 1:1 ring, the call id and invitation of a group ring. */
  private fun keyOf(callId: String, ringId: String) =
    if (ringId.isEmpty()) callId else "$callId|$ringId"

  fun ringing(ctx: Context, callId: String, ringId: String, caller: String) =
    put(ctx, RINGING + keyOf(callId, ringId), caller)

  fun ringingCaller(ctx: Context, callId: String, ringId: String): String? =
    read(ctx, RINGING + keyOf(callId, ringId))

  /** Every ring of `callId` stops being remembered as ringing (the stop paths name the call only). */
  fun forgetRinging(ctx: Context, callId: String) = synchronized(lock) {
    val rings = load(ctx, System.currentTimeMillis())
    val gone = rings.keys().asSequence()
      .filter { it == RINGING + callId || it.startsWith("$RINGING$callId|") }
      .toList()
    // Nothing of this call remembered: no write (a stop path on a phone that never rang).
    if (gone.isEmpty()) return@synchronized
    for (k in gone) rings.remove(k)
    store(ctx, rings)
  }

  /** A ring end that found no ring: `caller` null for the account's own word. */
  fun endedBeforeRing(ctx: Context, callId: String, ringId: String, caller: String?) =
    put(ctx, ENDED + keyOf(callId, ringId), caller ?: "")

  /**
   * True when that ring of `callId` from `caller` was ended before it came (by that caller, or by
   * the account's own word), inside the window; the record is spent.
   */
  fun takeEndedBeforeRing(ctx: Context, callId: String, ringId: String, caller: String): Boolean =
    synchronized(lock) {
      val key = ENDED + keyOf(callId, ringId)
      val rings = load(ctx, System.currentTimeMillis())
      val by = rings.optJSONObject(key)?.optString(KEY_BY) ?: return@synchronized false
      if (by.isNotEmpty() && by != caller) return@synchronized false
      rings.remove(key)
      store(ctx, rings)
      true
    }
}
