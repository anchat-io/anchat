package expo.modules.anchatbackgroundtask

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import java.lang.ref.WeakReference

/**
 * Holds spans of background time ([AnchatBackgroundTaskModule.begin]) as headless
 * JS tasks. The task (`AnchatBackgroundTime`, registered by the module's JS side)
 * does nothing but wait for its id to be ended; while it runs, React Native keeps
 * the app's timers going, and with them the work that asked for the time.
 *
 * A plain [Service], not React Native's `HeadlessJsTaskService`, for two reasons:
 *
 *  - That class keeps ONE wake lock for every headless task service in the
 *    process, not reference-counted, and releases it whenever any of them is
 *    destroyed. A hold of ours ending a few hundred milliseconds after it began
 *    would take the lock from a mailbox pull still running beside it, screen off.
 *    This service keeps its own lock, with a timeout, and touches no other.
 *  - It stops itself when the task list it sees is empty, and it sees every
 *    task's end, its own or not. Another task ending just before ours started
 *    stopped the service under it. This one counts only the tasks it started.
 *
 * Only beside a running app: a hold has nothing to hold without one, so a start
 * with no React context runs nothing, and the intent is never redelivered. When
 * Android stops the service, the time is over: its tasks are ended with it.
 *
 * All of it runs on the main thread: `onStartCommand`, the task start, and the
 * task events (HeadlessJsTaskContext posts them there).
 */
class AnchatBackgroundTimeService : Service(), HeadlessJsTaskEventListener {
  private val ours = mutableSetOf<Int>()
  private var react: WeakReference<ReactContext>? = null
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val id = intent?.getStringExtra(EXTRA_ID)
    val context = currentReactContext()
    if (id.isNullOrBlank() || context == null) {
      Log.w(TAG, "background time not held: ${if (id.isNullOrBlank()) "no id" else "no app running"}")
      stopIfIdle()
      return START_NOT_STICKY
    }
    val tasks = HeadlessJsTaskContext.getInstance(context)
    if (react?.get() !== context) {
      react?.get()?.let { HeadlessJsTaskContext.getInstance(it).removeTaskEventListener(this) }
      tasks.addTaskEventListener(this)
      react = WeakReference(context)
    }
    val data = Arguments.createMap().apply {
      putString("id", id)
      putString("name", intent?.getStringExtra(EXTRA_NAME) ?: "")
    }
    try {
      holdWakeLock()
      ours.add(tasks.startTask(HeadlessJsTaskConfig(TASK_NAME, data, TIMEOUT_MS, true)))
    } catch (e: Exception) {
      Log.e(TAG, "background time not held: ${e.message}")
      stopIfIdle()
    }
    return START_NOT_STICKY
  }

  override fun onHeadlessJsTaskStart(taskId: Int) = Unit

  override fun onHeadlessJsTaskFinish(taskId: Int) {
    if (ours.remove(taskId)) stopIfIdle()
  }

  override fun onDestroy() {
    val context = react?.get()
    if (context != null) {
      val tasks = HeadlessJsTaskContext.getInstance(context)
      tasks.removeTaskEventListener(this)
      // Stopped by Android while a hold still ran: the time is over.
      for (taskId in ours) if (tasks.isTaskRunning(taskId)) tasks.finishTask(taskId)
    }
    ours.clear()
    releaseWakeLock()
    super.onDestroy()
  }

  private fun stopIfIdle() {
    if (ours.isNotEmpty()) return
    releaseWakeLock()
    stopSelf()
  }

  /** This service's own lock: acquired again by each hold, which moves its timeout on. */
  private fun holdWakeLock() {
    val lock = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "anchat:background-time")
      .apply { setReferenceCounted(false) }
      .also { wakeLock = it }
    lock.acquire(TIMEOUT_MS + WAKE_LOCK_MARGIN_MS)
  }

  private fun releaseWakeLock() {
    wakeLock?.let { if (it.isHeld) it.release() }
  }

  private fun currentReactContext(): ReactContext? =
    runCatching { (application as? ReactApplication)?.reactHost?.currentReactContext }.getOrNull()

  companion object {
    const val TAG = "AnchatBackgroundTime"

    /** The task's name in AppRegistry (modules/anchat-background-task/src/index.ts). */
    const val TASK_NAME = "AnchatBackgroundTime"

    /**
     * The longest one hold lasts if JS never ends it: about what iOS grants. The
     * outbox's drain inside held time stops at 25 s (OutboxLifecycleGuard).
     */
    const val TIMEOUT_MS = 30_000L

    /** The lock outlives the task's timeout by this, never by more. */
    private const val WAKE_LOCK_MARGIN_MS = 5_000L

    const val EXTRA_ID = "anchat_background_time_id"
    const val EXTRA_NAME = "anchat_background_time_name"
  }
}
