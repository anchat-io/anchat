package expo.modules.anchatntfy

import android.content.Context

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
 * SharedPreferences, credential-encrypted storage: a ring is opened only after the first unlock.
 * Entries carry their minute and are pruned on every write. Nothing here is logged.
 */
internal object RingMemory {
  private const val PREFS = "anchat_ring_memory"
  private const val RINGING = "ringing:"
  private const val ENDED = "ended:"
  /** The ring window and its slack (CallNotifications' CANCELLED_TTL_MS). */
  const val KEEP_MS = 90_000L

  private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun put(ctx: Context, key: String, caller: String) {
    val p = prefs(ctx)
    val now = System.currentTimeMillis()
    val e = p.edit()
    for ((k, v) in p.all) {
      val at = (v as? String)?.substringAfterLast('|')?.toLongOrNull() ?: 0L
      if (now - at > KEEP_MS) e.remove(k)
    }
    e.putString(key, "$caller|$now").apply()
  }

  private fun read(ctx: Context, key: String): String? {
    val v = prefs(ctx).getString(key, null) ?: return null
    val at = v.substringAfterLast('|').toLongOrNull() ?: return null
    if (System.currentTimeMillis() - at > KEEP_MS) return null
    return v.substringBeforeLast('|')
  }

  /** A ring's key: the call id of a 1:1 ring, the call id and invitation of a group ring. */
  private fun keyOf(callId: String, ringId: String) =
    if (ringId.isEmpty()) callId else "$callId|$ringId"

  fun ringing(ctx: Context, callId: String, ringId: String, caller: String) =
    put(ctx, RINGING + keyOf(callId, ringId), caller)

  fun ringingCaller(ctx: Context, callId: String, ringId: String): String? =
    read(ctx, RINGING + keyOf(callId, ringId))

  /** Every ring of `callId` stops being remembered as ringing (the stop paths name the call only). */
  fun forgetRinging(ctx: Context, callId: String) {
    val p = prefs(ctx)
    val e = p.edit()
    for (k in p.all.keys) {
      if (k == RINGING + callId || k.startsWith("$RINGING$callId|")) e.remove(k)
    }
    e.apply()
  }

  /** A ring end that found no ring: `caller` null for the account's own word. */
  fun endedBeforeRing(ctx: Context, callId: String, ringId: String, caller: String?) =
    put(ctx, ENDED + keyOf(callId, ringId), caller ?: "")

  /**
   * True when that ring of `callId` from `caller` was ended before it came (by that caller, or by
   * the account's own word), inside the window; the record is spent.
   */
  fun takeEndedBeforeRing(ctx: Context, callId: String, ringId: String, caller: String): Boolean {
    val key = ENDED + keyOf(callId, ringId)
    val by = read(ctx, key) ?: return false
    if (by.isNotEmpty() && by != caller) return false
    prefs(ctx).edit().remove(key).apply()
    return true
  }
}
