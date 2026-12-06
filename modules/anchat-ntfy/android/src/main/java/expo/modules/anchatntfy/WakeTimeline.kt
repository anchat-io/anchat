package expo.modules.anchatntfy

import android.os.Process
import android.os.SystemClock
import android.util.Log

/**
 * Where a background message notification's time goes, from the push to the post (~11 s after a cold start on the Seeker, Play, FCM). A release build strips the
 * JavaScript's console, so the measurement is native: `Log.i` survives.
 *
 * One timeline at a time for the process, opened by [WakeDispatch] when a wake that may become a
 * message notification reaches it, closed by the first message notification posted
 * ([MessageNotifications.post]), by the headless task's end with nothing posted, or by the
 * dispatch itself when the wake started no task. Each step on the way calls [mark] once it is
 * done; the native steps here, the JavaScript ones through the module's `wakeMark`. The close
 * writes ONE line:
 *
 * `wake.timeline cold=<true|false> wakes=<n> end=<outcome> ended=<ms> <mark>=<ms|null> ...`
 *
 * every time in milliseconds of [SystemClock.elapsedRealtime] relative to `wake_received`, the
 * marks in [MARKS]'s order, a mark that did not happen `null` — never 0, which would read as
 * "instant" (the rule: "A measurement that can be absent must never report zero").
 * `process_start` is negative (the process began before the wake). `cold` is true when this is the
 * process's first wake and no JavaScript had started in it before (the process was started for
 * the wake). `wakes` counts the wakes that reached the dispatch while the timeline was open (a
 * second wake joins it: a timeline holds no id, so it cannot tell two wakes' steps apart).
 *
 * No id, no account, no content: names and times only. Nothing waits on a mark, and nothing is
 * decided from one.
 */
object WakeTimeline {
  const val TAG = "AnchatWakeTimeline"

  /** The line's first word: what `adb logcat` is filtered on. */
  const val LINE = "wake.timeline"

  const val WAKE_RECEIVED = "wake_received"
  const val PROCESS_START = "process_start"
  const val TASK_SERVICE_STARTED = "task_service_started"
  const val NOTIFICATION_POSTED = "notification_posted"

  /** Every mark, in the order a cold start passes them (the line's order). */
  val MARKS: List<String> = listOf(
    WAKE_RECEIVED,
    PROCESS_START,
    TASK_SERVICE_STARTED,
    // The JavaScript's (src/infrastructure/notify/wakeMark.ts).
    "js_task_entered",
    "account_restored",
    "db_open",
    "stack_built",
    // The session bound from the pair an earlier process kept.
    "binding_reused",
    "session_bound",
    "socket_connected",
    "mailbox_serving",
    // A wake's own way to its pull ready; what the page owes judged in its commit.
    "wake_pull_ready",
    "owed_judged",
    // The page owed the person nothing (the message, if any, comes later).
    "page_owed_nothing",
    "first_page_committed",
    // The page's judgement waited behind an interval already being told;
    // or it was thrown away (the mark moved) and its interval read afresh.
    "judged_page_waited",
    "judgement_discarded",
    // The person's notifications are judged and their posts begin (never the sender's receipt).
    "posting",
    NOTIFICATION_POSTED,
  )

  /**
   * A timeline open this long has lost its close (a task Android ended without telling, a wake
   * whose post never came): the task's budget (60 s, [DepositWake.TASK_TIMEOUT_MS]) and its
   * shutdown's 10 s. The next wake writes it as `end=abandoned` and opens its own.
   */
  private const val ABANDONED_AFTER_MS = 70_000L

  private val lock = Any()

  /** The open timeline's marks, by [MARKS] index; null while none is open. */
  private var marks: Array<Long?>? = null
  private var wakes = 0
  private var cold = false

  /** A wake already reached the dispatch in this process. */
  private var anyWakeBefore = false

  /** The module's JavaScript started in this process ([AnchatNtfyModule] `OnCreate`). */
  @Volatile
  var jsStarted: Boolean = false

  /**
   * A wake that may become a message notification reached the dispatch at [receivedAt]
   * (`elapsedRealtime`, read when the dispatch was entered). Opens the timeline, or joins the
   * open one.
   */
  fun begin(receivedAt: Long) = diagnostic("begin") {
    synchronized(lock) {
      val open = marks
      if (open != null) {
        val since = receivedAt - (open[0] ?: receivedAt)
        if (since < ABANDONED_AFTER_MS) {
          wakes += 1
          anyWakeBefore = true
          return@synchronized
        }
        write(open, "abandoned", receivedAt)
      }
      val fresh = arrayOfNulls<Long>(MARKS.size)
      fresh[0] = receivedAt
      fresh[MARKS.indexOf(PROCESS_START)] = Process.getStartElapsedRealtime()
      marks = fresh
      wakes = 1
      cold = !anyWakeBefore && !jsStarted
      anyWakeBefore = true
    }
  }

  /** The step [name] is done: kept when it is the first such step of the open timeline. */
  fun mark(name: String) = diagnostic("mark") {
    val at = SystemClock.elapsedRealtime()
    val index = MARKS.indexOf(name)
    if (index < 0) {
      Log.w(TAG, "wake.mark_unknown: $name")
      return@diagnostic
    }
    synchronized(lock) {
      val open = marks ?: return@synchronized
      if (open[index] == null) open[index] = at
    }
  }

  /** The open timeline ends: written as one line with [outcome], and closed. No-op when none is open. */
  fun end(outcome: String) = diagnostic("end") {
    val at = SystemClock.elapsedRealtime()
    synchronized(lock) {
      val open = marks ?: return@synchronized
      write(open, outcome, at)
      marks = null
    }
  }

  /** A message notification was posted: the wake's end. */
  fun posted() {
    mark(NOTIFICATION_POSTED)
    end("posted")
  }

  private fun write(open: Array<Long?>, outcome: String, endedAt: Long) {
    val received = open[0] ?: return
    val line = StringBuilder(LINE)
      .append(" cold=").append(cold)
      .append(" wakes=").append(wakes)
      .append(" end=").append(outcome)
      .append(" ended=").append(endedAt - received)
    for ((i, name) in MARKS.withIndex()) {
      // A mark that did not happen is null: absent is not zero.
      val value = open[i]?.let { (it - received).toString() } ?: "null"
      line.append(' ').append(name).append('=').append(value)
    }
    Log.i(TAG, line.toString())
  }

  /**
   * A failure of the measurement is said and goes no further: this is diagnostics, and a
   * timeline that cannot be kept must never stop the wake, the task or the post it measures.
   * The one place in this module where a failure is logged and ignored, and only for that reason.
   */
  private inline fun diagnostic(step: String, block: () -> Unit) {
    try {
      block()
    } catch (e: Exception) {
      Log.w(TAG, "wake.timeline_failed: $step (${e.javaClass.simpleName}: ${e.message})")
    }
  }
}
