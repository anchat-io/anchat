package expo.modules.anchatntfy

import android.content.Context
import android.os.Looper
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The small records of this phone's calls, notifications and pushes, none plaintext at rest.
 *
 * | Record              | What it holds                                                  | Kept                     |
 * |---------------------|----------------------------------------------------------------|--------------------------|
 * | `ring-memory`       | the caller of each ring shown, and ends that came before rings | 90 s after its last write |
 * | `call-action`       | an Accept or Open on a ring's notification, until JS takes it   | 120 s                    |
 * | `message-tap`       | a tapped message notification, until JS takes it               | 300 s                    |
 * | `wake-state`        | the account the wake dispatch works for, and the app's title   | until the account leaves |
 * | `push-subscription` | the APK's push server, topic and title                         | until it stops           |
 * | `feed-told`         | the account's told feed position ([FeedTold])                  | until the account leaves |
 *
 * Each is one [RecordSlot] over a [SealedFile] (`<name>.bin` in the no-backup directory, sealed
 * under a Keystore key of its own). No id, account or time names a file or a key. A record is
 * loaded once per process and then served from memory; a write changes memory at once and its
 * file follows on the one background thread here when the writer is the main thread or a ring.
 */
internal object PhoneRecords {
  private const val TAG = "AnchatRecords"

  const val RING_MEMORY = "ring-memory"
  const val CALL_ACTION = "call-action"
  const val MESSAGE_TAP = "message-tap"
  const val WAKE_STATE = "wake-state"
  const val PUSH_SUBSCRIPTION = "push-subscription"
  const val FEED_TOLD = "feed-told"

  /** The one thread files are sealed on behind their writes, and lifetimes are timed on. */
  private val thread = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "anchat-records").apply { isDaemon = true }
  }

  private val slots = HashMap<String, RecordSlot>()

  /** The record [name]'s slot, made once per process. */
  @Synchronized
  fun slot(
    ctx: Context,
    name: String,
    keepMs: Long?,
    holdWhenBusy: Boolean,
    adopt: (() -> Adopted?)?,
  ): RecordSlot = slots.getOrPut(name) {
    RecordSlot(
      name = name,
      store = SealedFile(ctx, name),
      keepMs = keepMs,
      holdWhenBusy = holdWhenBusy,
      adopt = adopt,
      behind = { r -> thread.execute(guarded(name, r)) },
      later = { ms, r -> thread.schedule(guarded(name, r), ms, TimeUnit.MILLISECONDS) },
      onMainThread = { Looper.myLooper() == Looper.getMainLooper() },
      now = System::currentTimeMillis,
      say = ::say,
    )
  }

  fun ringMemory(ctx: Context): RecordSlot {
    val app = ctx.applicationContext
    return slot(app, RING_MEMORY, RingMemory.KEEP_MS, false) { LegacyPlainPrefs.ringMemory(app) }
  }

  fun callAction(ctx: Context): RecordSlot {
    val app = ctx.applicationContext
    return slot(app, CALL_ACTION, CallNotifications.PENDING_TTL_MS, false) { LegacyPlainPrefs.callAction(app) }
  }

  fun messageTap(ctx: Context): RecordSlot {
    val app = ctx.applicationContext
    return slot(app, MESSAGE_TAP, MessageNotifications.PENDING_TTL_MS, false) { LegacyPlainPrefs.messageTap(app) }
  }

  /** Kept when the Keystore fails this once: losing it would drop every wake. */
  fun wakeState(ctx: Context): RecordSlot {
    val app = ctx.applicationContext
    return slot(app, WAKE_STATE, null, true) { LegacyPlainPrefs.wakeState(app) }
  }

  /** Kept when the Keystore fails this once: losing it would leave the APK with no pushes. */
  fun pushSubscription(ctx: Context): RecordSlot {
    val app = ctx.applicationContext
    return slot(app, PUSH_SUBSCRIPTION, null, true) { LegacyPlainPrefs.subscription(app) }
  }

  /** Kept when the Keystore fails this once: losing it would tell the account's messages again. */
  fun feedTold(ctx: Context): RecordSlot {
    val app = ctx.applicationContext
    return slot(app, FEED_TOLD, null, true) {
      FeedTold.adopt(
        FeedTold.retiredFiles(app),
        read = { f -> try { f.readText(Charsets.UTF_8) } catch (_: Exception) { null } },
        lastModified = { f -> f.lastModified() },
        delete = { f -> f.delete() },
      )
    }
  }

  private fun all(ctx: Context) =
    listOf(
      ringMemory(ctx),
      callAction(ctx),
      messageTap(ctx),
      wakeState(ctx),
      pushSubscription(ctx),
      feedTold(ctx),
    )

  /**
   * Behind: every record is loaded (an earlier build's plaintext is taken in and sealed) and the
   * expired ones go. Called when a process starts for any reason, so no later read on the main
   * thread or on a ring's way opens a record.
   */
  fun warm(ctx: Context) {
    val app = ctx.applicationContext
    thread.execute(
      guarded("warm") {
        for (slot in all(app)) {
          slot.get()
          slot.expire()
        }
      },
    )
  }

  /** Behind: the expired records go, by their files' age, unopened. */
  fun sweep(ctx: Context) {
    val app = ctx.applicationContext
    thread.execute(
      guarded("sweep") {
        ringMemory(app).expire()
        callAction(app).expire()
        messageTap(app).expire()
      },
    )
  }

  /**
   * What accounts leaving this phone left in the records goes with them, before this returns:
   * the copy, the file and, when a record is left empty, its key.
   *
   *  - [accountId] set: that account leaves (signed out, forgotten, vanished, its device removed).
   *    The ring memory whole (only the active account's rings are recorded); a call action or a
   *    message tap that names it or names no account; the active account when it is this one;
   *    the subscription when the active account (read first) is this one or there is none; the
   *    told feed position when it is this account's. A record that cannot be read this once goes
   *    whole: an erase never waits for a read.
   *  - [accountId] null: the launch sweep. Only what names an account not in [keepAccountIds]
   *    goes; what names no account stays, and a record that cannot be read is left alone.
   */
  fun erase(ctx: Context, accountId: String?, keepAccountIds: List<String>?) {
    if (accountId == null && keepAccountIds == null) return
    val app = ctx.applicationContext
    val keep = keepAccountIds ?: emptyList()
    /** Whether a record naming [owner] (null: none) goes. */
    fun goes(owner: String?): Boolean =
      if (accountId != null) owner == null || owner == accountId else owner != null && owner !in keep
    // Every record's erase is tried, whatever an earlier one threw; the first failure is thrown
    // after, so the JavaScript that asked is told and one record never keeps another on the phone.
    var failure: Exception? = null
    fun attempt(erase: () -> Unit) {
      try {
        erase()
      } catch (e: Exception) {
        if (failure == null) failure = e
      }
    }

    val wake = wakeState(app)
    val wakeText = wake.get()
    val wakeKnown = wake.loaded()
    val state = WakeDispatch.State.parse(wakeText)
    val active = state.activeUserId

    // MUTATION: the ring memory kept past its account — the callers of its last rings outlive it.
    val ring = ringMemory(app)
    if (accountId != null || (wakeKnown && (active == null || active !in keep))) {
      attempt { ring.erase() }
    }

    val action = callAction(app)
    val actionText = action.get()
    if (actionText != null && goes(CallNotifications.pendingRecipientOf(actionText))) {
      attempt { action.erase() }
    }

    val tap = messageTap(app)
    val tapText = tap.get()
    if (tapText != null && goes(MessageNotifications.pendingAccountOf(tapText))) {
      attempt { tap.erase() }
    }

    val subscription = pushSubscription(app)
    if (!wakeKnown) {
      if (accountId != null) attempt { subscription.erase() }
    } else if (accountId != null && (active == null || active == accountId)) {
      attempt { subscription.erase() }
    } else if (accountId == null && (active == null || active !in keep)) {
      attempt { subscription.erase() }
    }

    // MUTATION: the feed position kept past its account.
    val feed = feedTold(app)
    val feedText = feed.get()
    if (!feed.loaded()) {
      if (accountId != null) attempt { feed.erase() }
    } else if (feedText != null && goes(FeedTold.accountOf(feedText))) {
      attempt { feed.erase() }
    }

    if (!wakeKnown) {
      if (accountId != null) attempt { wake.erase() }
    } else if (active != null && goes(active)) {
      val left = WakeDispatch.stateRecord(null, state.appName)
      if (left == null) attempt { wake.erase() } else wake.set(left)
    }
    failure?.let { throw it }
  }

  /** The APK's push subscription, as its record holds it. */
  data class Subscription(val baseUrl: String, val topic: String, val appName: String) {
    fun record(): String =
      JSONObject().put("v", 1).put("baseUrl", baseUrl).put("topic", topic).put("appName", appName)
        .toString()

    companion object {
      /** The record's subscription, or null when it holds none (or is not one). */
      fun parse(text: String?): Subscription? {
        if (text == null) return null
        val o = try {
          JSONObject(text)
        } catch (_: Exception) {
          return null
        }
        val baseUrl = o.optString("baseUrl")
        val topic = o.optString("topic")
        if (o.optInt("v") != 1 || baseUrl.isBlank() || topic.isBlank()) return null
        return Subscription(baseUrl, topic, o.optString("appName").ifBlank { WakeDispatch.DEFAULT_APP_NAME })
      }
    }
  }

  /** A task on the records' thread that never takes the thread down with it; a failure is said by name. */
  private fun guarded(name: String, r: Runnable) = Runnable {
    try {
      r.run()
    } catch (e: Exception) {
      Log.e(TAG, "records.task_failed name=$name: ${e.javaClass.simpleName}")
    }
  }

  private fun say(line: String) {
    if (line.startsWith("records.loaded") || line.startsWith("records.adopted")) Log.i(TAG, line)
    else Log.w(TAG, line)
  }
}
