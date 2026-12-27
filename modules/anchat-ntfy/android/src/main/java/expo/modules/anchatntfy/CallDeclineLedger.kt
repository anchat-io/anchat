package expo.modules.anchatntfy

import android.content.Context
import android.util.Log
import expo.modules.anchatnotify.NotificationDirectoryStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException

/**
 * The declines made on the incoming-call notification that are still owed to their caller.
 *
 * A Decline is a broadcast ([CallActionReceiver]): it takes the ring down at once, and the
 * caller hears of it only when the account's JavaScript sends the decline. That JavaScript may
 * not be running (the app killed, or behind with its timers stopped), so the decline is written
 * here first, with only what sending it needs of the ring ([minimal]), and then the headless task
 * `AnchatCallDecline` ([AnchatCallDeclineTaskService]) is started to send it. An entry stays until
 * JS settles it (the decline went, or the server settled the call otherwise): a process that dies
 * before that leaves it for the next start of the task or of the app.
 *
 * NOTHING HERE IS PLAINTEXT AT REST. The whole ledger is one record sealed with the notification
 * directory's seal ([NotificationDirectoryStore.sealRecord]: AES-256-GCM under a non-exportable
 * Android Keystore key of its own, destroyed with every directory by its erase-all), written
 * atomically to app-private storage that is never backed up. No call id, deposit id, account or
 * time names a file or a key. A seal that fails writes nothing: the decline stays local only, as
 * before the first unlock, and that is logged by name. A record that does not open is logged by
 * name and dropped, never read as anything.
 *
 * Bounded twice, inside the seal: entries older than [KEEP_MS] go, and at most [MAX_ENTRIES] are
 * kept, the oldest dropped first. Pruned on every record and every read. Written only after the
 * phone's first unlock (the receiver refuses before), when the Keystore key is usable. Every
 * operation is one synchronized step: the receiver, the task's service and the module's thread
 * reach it apart. Nothing is logged but counts and outcomes.
 */
internal object CallDeclineLedger {
  private const val TAG = "AnchatCallDecline"

  /** The seal's key name, and the record's AAD ([NotificationDirectoryStore.sealRecord]). */
  private const val SEAL_NAME = "call-declines"
  private const val FILE_NAME = "call-declines.bin"

  /** How long an unsettled decline is kept: a ring deposit opened later is answered as declined. */
  const val KEEP_MS = 24 * 60 * 60_000L

  /** The most declines kept at once. */
  const val MAX_ENTRIES = 16

  private const val KEY_CALL_ID = "callId"
  private const val KEY_PAYLOAD = "payload"
  private const val KEY_AT = "at"
  private const val KEY_RAN = "ran"

  /** One unsettled decline: the ring's payload, when it was declined, whether its task started. */
  data class Entry(val callId: String, val payload: String, val at: Long, val ran: Boolean)

  /**
   * Of the ring's payload, only what declining it needs: which call and ring, whose (this phone's
   * own account the ring was opened for), and the deposit the ring rode with (the judge finds the
   * ring by it, and takes the caller from the ring it opens). A ring posted before the first
   * unlock names none of that: its sealed `r` and its tag `t` are kept instead, for the app to
   * open it. Never the caller, the caller's device, a name or a conversation.
   */
  private val KEPT_FIELDS = listOf(
    "type", "callId", "callKind", "startedAt", "timestamp", "ringState",
    "recipientUserId", "ringDepositId",
  )
  private val KEPT_FIELDS_LOCKED = listOf("r", "t")

  fun minimal(payload: String): String? {
    val all = try {
      JSONObject(payload)
    } catch (_: Exception) {
      return null
    }
    val out = JSONObject()
    for (k in KEPT_FIELDS) if (all.has(k)) out.put(k, all.get(k))
    if (all.optString("ringState") == CallNotifications.RING_STATE_LOCKED) {
      for (k in KEPT_FIELDS_LOCKED) if (all.has(k)) out.put(k, all.get(k))
    }
    return out.toString()
  }

  // noBackupFilesDir: app-private and never in a cloud or device-to-device backup.
  private fun file(ctx: Context) = File(ctx.noBackupFilesDir, FILE_NAME)

  /**
   * The ledger as it stands; whether reading it dropped anything (expired); and whether it could
   * not be read this once ([held]: the Keystore failed, the file is kept and nothing is written
   * over it).
   */
  private class Loaded(val entries: MutableList<Entry>, val pruned: Boolean, val held: Boolean = false)

  /** The ledger as it stands, expired entries left out; empty when there is none or it does not open. */
  private fun read(ctx: Context, now: Long): Loaded {
    val f = file(ctx)
    if (!f.exists()) return Loaded(mutableListOf(), false)
    val plain = try {
      String(NotificationDirectoryStore.openRecord(SEAL_NAME, f.readBytes()), Charsets.UTF_8)
    } catch (e: NotificationDirectoryStore.DirectoryUnreadableException) {
      Log.e(TAG, "decline.ledger_unreadable: ${e.javaClass.simpleName}")
      // Only a record that never opens again goes (its key gone, its bytes altered, a format this
      // build does not read). A Keystore that failed this once keeps it, for the next read.
      // MUTATION: deleted on any failure — a busy Keystore loses every pending decline.
      if (!e.permanent) {
        // Unread for longer than any entry lives: whatever it seals is expired, so it goes with
        // its key — a Keystore that keeps failing never holds the ledger (or refuses every new
        // decline) past the bound.
        // MUTATION: kept while unreadable — sealed entries outlive their day, and no decline is
        //   ever recorded again.
        if (now - f.lastModified() > KEEP_MS) {
          dropRecord(ctx)
          return Loaded(mutableListOf(), false)
        }
        return Loaded(mutableListOf(), false, held = true)
      }
      f.delete()
      return Loaded(mutableListOf(), false)
    } catch (e: IOException) {
      Log.e(TAG, "decline.ledger_unreadable: ${e.javaClass.simpleName}")
      return Loaded(mutableListOf(), false, held = true)
    }
    val out = mutableListOf<Entry>()
    val list = try {
      JSONArray(plain)
    } catch (_: Exception) {
      Log.e(TAG, "decline.ledger_unreadable: not a list")
      return Loaded(out, true)
    }
    for (i in 0 until list.length()) {
      val o = list.optJSONObject(i) ?: continue
      val callId = o.optString(KEY_CALL_ID)
      val payload = o.optString(KEY_PAYLOAD)
      val at = o.optLong(KEY_AT, 0L)
      if (callId.isEmpty() || payload.isEmpty() || at <= 0L || now - at > KEEP_MS) continue
      out.add(Entry(callId, payload, at, o.optBoolean(KEY_RAN, false)))
    }
    return Loaded(out, out.size != list.length())
  }

  /**
   * Seal [entries] (the newest [MAX_ENTRIES]) and replace the ledger atomically; with none, the
   * ledger goes. False when the seal or the write failed: nothing was written in the clear.
   */
  private fun store(ctx: Context, entries: List<Entry>): Boolean {
    val f = file(ctx)
    val kept = entries.sortedByDescending { it.at }.take(MAX_ENTRIES)
    if (kept.isEmpty()) {
      if (f.exists() && !f.delete()) Log.w(TAG, "decline.ledger_delete_failed")
      return true
    }
    val list = JSONArray()
    for (e in kept) {
      list.put(
        JSONObject().put(KEY_CALL_ID, e.callId).put(KEY_PAYLOAD, e.payload).put(KEY_AT, e.at)
          .put(KEY_RAN, e.ran),
      )
    }
    return try {
      val sealed = NotificationDirectoryStore.sealRecord(SEAL_NAME, list.toString().toByteArray(Charsets.UTF_8))
      val temp = File(f.parentFile, f.name + ".tmp")
      temp.outputStream().use { it.write(sealed) }
      if (!temp.renameTo(f)) throw IOException("could not replace the ledger")
      true
    } catch (e: Exception) {
      // Never written in the clear: the decline stays local only.
      Log.e(TAG, "decline.ledger_seal_failed: ${e.javaClass.simpleName}")
      false
    }
  }

  /**
   * Record the decline of [callId], whose ring the notification showed with [payload]. Written
   * before the service is started: the start may be the last thing this process does, and the
   * entry is the only record of the decline. False when nothing could be written (unreadable
   * payload, or the seal failed): the decline is then local only.
   */
  @Synchronized
  fun record(ctx: Context, callId: String, payload: String): Boolean {
    val stored = minimal(payload)
    if (stored == null) {
      Log.w(TAG, "decline.ledger_payload_unreadable")
      return false
    }
    val now = System.currentTimeMillis()
    val loaded = read(ctx, now)
    if (loaded.held) return false
    val entries = loaded.entries.filter { it.callId != callId } + Entry(callId, stored, now, false)
    return store(ctx, entries)
  }

  /** The task for [callId] was started: said in the entry (the app's replay is told it). */
  @Synchronized
  fun taskStarted(ctx: Context, callId: String) {
    val loaded = read(ctx, System.currentTimeMillis())
    if (loaded.held || loaded.entries.none { it.callId == callId && !it.ran }) return
    store(ctx, loaded.entries.map { if (it.callId == callId) it.copy(ran = true) else it })
  }

  /** Every unsettled decline, oldest first; expired ones are removed as they are met. */
  @Synchronized
  fun list(ctx: Context): List<Entry> {
    val loaded = read(ctx, System.currentTimeMillis())
    // Expired ones go now, not at the next decline.
    if (loaded.pruned) store(ctx, loaded.entries)
    return loaded.entries.sortedBy { it.at }
  }

  /** The decline of [callId] is settled: forgotten. */
  @Synchronized
  fun settle(ctx: Context, callId: String) {
    val loaded = read(ctx, System.currentTimeMillis())
    if (loaded.held || loaded.entries.none { it.callId == callId }) return
    store(ctx, loaded.entries.filter { it.callId != callId })
  }

  /** The account a ring was opened for on this phone, as its kept payload names it, or null. */
  private fun accountOf(e: Entry): String? = try {
    JSONObject(e.payload).optString("recipientUserId").ifEmpty { null }
  } catch (_: Exception) {
    null
  }

  /** The record and then its key: what it sealed opens no more. */
  private fun dropRecord(ctx: Context) {
    val f = file(ctx)
    if (f.exists() && !f.delete()) Log.w(TAG, "decline.ledger_delete_failed")
    try {
      NotificationDirectoryStore.eraseRecordKey(SEAL_NAME)
    } catch (e: Exception) {
      Log.e(TAG, "decline.ledger_key_not_erased: ${e.javaClass.simpleName}")
    }
  }

  /**
   * Declines go with the accounts that leave this phone.
   *
   *  - [accountId] set: that account leaves (signed out, forgotten, vanished, its device removed).
   *    Its declines go, and any that names no account (a ring posted before the first unlock:
   *    whose it was cannot be told without opening it). A ledger the Keystore cannot read this
   *    once goes whole: an erase never waits for a read.
   *  - [accountId] null: the launch sweep. Only the declines of accounts no longer on this phone
   *    go: every one whose account is not in [keepAccountIds]. One that names no account stays
   *    (the seat or the replay opens it), and a ledger that cannot be read is left alone.
   *
   * With nothing left, the record AND its key go.
   */
  @Synchronized
  fun erase(ctx: Context, accountId: String?, keepAccountIds: List<String>?) {
    if (accountId == null && keepAccountIds == null) return
    val loaded = read(ctx, System.currentTimeMillis())
    // MUTATION: the sweep erases what it cannot read — a busy Keystore at launch loses every decline.
    if (accountId == null && loaded.held) return
    val left = if (loaded.held) {
      emptyList()
    } else {
      loaded.entries.filter {
        val owner = accountOf(it)
        // MUTATION: entries kept past their account — an erased account's declines (its call and
        //   deposit ids, sealed) outlive it by a day.
        // MUTATION: the sweep drops entries that name no account — a ring declined before the
        //   first unlock is forgotten at every launch, before the app can open it.
        if (accountId != null) owner != null && owner != accountId
        else owner == null || owner in keepAccountIds!!
      }
    }
    if (!loaded.held && left.size == loaded.entries.size && !loaded.pruned) return
    if (left.isNotEmpty() && store(ctx, left)) return
    dropRecord(ctx)
  }
}
