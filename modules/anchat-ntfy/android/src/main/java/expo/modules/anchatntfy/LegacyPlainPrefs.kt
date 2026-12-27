package expo.modules.anchatntfy

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * What builds before the sealed records ([PhoneRecords]) left in SharedPreferences, as readable
 * text: read once into its record, then removed. It never writes a value.
 *
 * Each function answers the value in its record's form ([Adopted]) and what removes it: the
 * record's keys, then the preferences file once it holds no key (its backup copy with it).
 *
 *  - Short-lived records (ring memory, a call action, a message tap): the keys go whether or not
 *    the seal succeeded. The value is in the process's memory and at most minutes from its end;
 *    plaintext is never kept for it.
 *  - Long-lived records (the active account, the APK's subscription): the keys go only once the
 *    record is sealed. A failed seal keeps them for the next start, said by name
 *    (`records.adoption_held`): losing them would stop pushes.
 *
 * An entry already past its lifetime is not adopted, only removed. A phone whose old file is gone
 * pays one file check per record per process and never makes the file again.
 */
internal object LegacyPlainPrefs {
  private const val TAG = "AnchatRecords"

  private const val RING_PREFS = "anchat_ring_memory"
  private const val NTFY_PREFS = "anchat_ntfy"
  private const val WAKE_PREFS = "anchat_wake"

  private const val CALL_ACTION = "pending_call_action"
  private const val CALL_PAYLOAD = "pending_call_payload"
  private const val CALL_TS = "pending_call_ts"
  private val CALL_KEYS = listOf(CALL_ACTION, CALL_PAYLOAD, CALL_TS)

  private const val TAP_CONV = "pending_msg_conversation_id"
  private const val TAP_MSG = "pending_msg_message_id"
  private const val TAP_ROOM = "pending_msg_room_conversation_id"
  private const val TAP_TYPE = "pending_msg_type"
  private const val TAP_ACCOUNT = "pending_msg_account_id"
  private const val TAP_TS = "pending_msg_ts"
  private val TAP_KEYS = listOf(TAP_CONV, TAP_MSG, TAP_ROOM, TAP_TYPE, TAP_ACCOUNT, TAP_TS)

  private const val WAKE_ACTIVE = "activeUserId"
  private const val WAKE_APP_NAME = "appName"

  private const val SUB_BASE_URL = "baseUrl"
  private const val SUB_TOPIC = "topic"
  private const val SUB_APP_NAME = "appName"
  private val SUB_KEYS = listOf(SUB_BASE_URL, SUB_TOPIC, SUB_APP_NAME)

  /** The ring memory's entries not older than its window, in the record's form. */
  fun ringMemory(ctx: Context): Adopted? {
    val prefs = open(ctx, RING_PREFS) ?: return null
    val now = System.currentTimeMillis()
    val rings = JSONObject()
    var newest = 0L
    for ((k, v) in prefs.all) {
      val raw = v as? String ?: continue
      val at = raw.substringAfterLast('|').toLongOrNull() ?: continue
      if (now - at > RingMemory.KEEP_MS || at - now > RingMemory.KEEP_MS) continue
      rings.put(k, JSONObject().put(RingMemory.KEY_BY, raw.substringBeforeLast('|')).put(RingMemory.KEY_AT, at))
      newest = maxOf(newest, at)
    }
    val keys = prefs.all.keys.toList()
    val settle = shortLived(ctx, RING_PREFS, keys)
    if (rings.length() == 0) {
      settle(false)
      return null
    }
    return Adopted(RingMemory.record(rings), newest, settle)
  }

  /** An Accept or Open pressed on a ring's notification, not older than its window. */
  fun callAction(ctx: Context): Adopted? {
    val prefs = open(ctx, NTFY_PREFS) ?: return null
    if (CALL_KEYS.none { prefs.contains(it) }) return null
    val action = prefs.getString(CALL_ACTION, null)
    val payload = prefs.getString(CALL_PAYLOAD, null)
    val at = prefs.getLong(CALL_TS, 0L)
    val settle = shortLived(ctx, NTFY_PREFS, CALL_KEYS)
    if (action.isNullOrBlank() || payload.isNullOrBlank() || !fresh(at, CallNotifications.PENDING_TTL_MS)) {
      settle(false)
      return null
    }
    return Adopted(CallNotifications.pendingRecord(action, payload, at), at, settle)
  }

  /** A tapped message notification, not older than its window. */
  fun messageTap(ctx: Context): Adopted? {
    val prefs = open(ctx, NTFY_PREFS) ?: return null
    if (TAP_KEYS.none { prefs.contains(it) }) return null
    val conv = prefs.getString(TAP_CONV, null) ?: ""
    val type = prefs.getString(TAP_TYPE, null) ?: ""
    val at = prefs.getLong(TAP_TS, 0L)
    val settle = shortLived(ctx, NTFY_PREFS, TAP_KEYS)
    if ((conv.isBlank() && type.isBlank()) || !fresh(at, MessageNotifications.PENDING_TTL_MS)) {
      settle(false)
      return null
    }
    val tap = MessageNotifications.PendingMessageTap(
      conv,
      prefs.getString(TAP_MSG, null) ?: "",
      prefs.getString(TAP_ROOM, null) ?: "",
      type,
      prefs.getString(TAP_ACCOUNT, null) ?: "",
      at,
    )
    return Adopted(MessageNotifications.pendingRecord(tap), at, settle)
  }

  /** The account the wake dispatch works for, and the title a notification takes without a name. */
  fun wakeState(ctx: Context): Adopted? {
    val prefs = open(ctx, WAKE_PREFS) ?: return null
    val active = prefs.getString(WAKE_ACTIVE, null)?.ifBlank { null }
    val appName = prefs.getString(WAKE_APP_NAME, null)?.ifBlank { null }
    val keys = listOf(WAKE_ACTIVE, WAKE_APP_NAME)
    val record = WakeDispatch.stateRecord(active, appName ?: WakeDispatch.DEFAULT_APP_NAME)
    if (record == null) {
      // Nothing worth a record: the old keys go now.
      remove(ctx, WAKE_PREFS, keys)
      return null
    }
    return Adopted(record, System.currentTimeMillis(), longLived(ctx, PhoneRecords.WAKE_STATE, WAKE_PREFS, keys))
  }

  /** The APK's push subscription: its server, its topic and the title of its notification. */
  fun subscription(ctx: Context): Adopted? {
    val prefs = open(ctx, NTFY_PREFS) ?: return null
    if (SUB_KEYS.none { prefs.contains(it) }) return null
    val baseUrl = prefs.getString(SUB_BASE_URL, null)
    val topic = prefs.getString(SUB_TOPIC, null)
    val appName = prefs.getString(SUB_APP_NAME, null)?.ifBlank { null } ?: WakeDispatch.DEFAULT_APP_NAME
    if (baseUrl.isNullOrBlank() || topic.isNullOrBlank()) {
      remove(ctx, NTFY_PREFS, SUB_KEYS)
      return null
    }
    return Adopted(
      PhoneRecords.Subscription(baseUrl, topic, appName).record(),
      System.currentTimeMillis(),
      longLived(ctx, PhoneRecords.PUSH_SUBSCRIPTION, NTFY_PREFS, SUB_KEYS),
    )
  }

  /** The old file's preferences, or null when it is gone (opened only when it is there). */
  private fun open(ctx: Context, prefs: String): SharedPreferences? {
    val dir = File(ctx.applicationInfo.dataDir, "shared_prefs")
    if (!File(dir, "$prefs.xml").exists() && !File(dir, "$prefs.xml.bak").exists()) return null
    return ctx.getSharedPreferences(prefs, Context.MODE_PRIVATE)
  }

  private fun fresh(at: Long, keepMs: Long): Boolean {
    val age = System.currentTimeMillis() - at
    return at > 0L && age <= keepMs && age >= -keepMs
  }

  /** Removed whether or not the seal succeeded. */
  private fun shortLived(ctx: Context, prefs: String, keys: List<String>): (Boolean) -> Unit =
    { _ -> remove(ctx, prefs, keys) }

  /** Removed only once sealed; kept, and said, when the seal failed. */
  private fun longLived(ctx: Context, record: String, prefs: String, keys: List<String>): (Boolean) -> Unit =
    { sealed ->
      if (sealed) remove(ctx, prefs, keys) else Log.w(TAG, "records.adoption_held name=$record")
    }

  /** The keys go; a file left with none goes too, its backup copy with it. */
  @Synchronized
  private fun remove(ctx: Context, prefs: String, keys: List<String>) {
    val p = ctx.getSharedPreferences(prefs, Context.MODE_PRIVATE)
    val edit = p.edit()
    for (k in keys) edit.remove(k)
    if (!edit.commit()) {
      Log.w(TAG, "records.legacy_remove_failed prefs=$prefs")
      return
    }
    if (p.all.isEmpty() && !ctx.deleteSharedPreferences(prefs)) {
      Log.w(TAG, "records.legacy_delete_failed prefs=$prefs")
    }
  }
}
