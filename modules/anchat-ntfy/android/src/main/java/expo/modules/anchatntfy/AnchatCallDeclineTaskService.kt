package expo.modules.anchatntfy

import android.content.Context
import android.content.Intent
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Runs the JS task that sends a Decline pressed on the incoming-call notification
 * (`AnchatCallDecline`, registered in the app's entry file): the Android counterpart of the
 * background time the iPhone holds around a CallKit decline.
 *
 * A ring starts no JavaScript, and React Native stops JS timers while the app is behind and no
 * headless task runs: the decline's reconnect and pull waited until something else woke the app,
 * and with the app killed nothing sent it at all. The task is what runs the timers: beside the
 * app's own stack it proves that stack's socket and declines through it; with no app in the
 * process it builds the account's stack as a wake, answers the declined ring and tears it down.
 *
 * Started only by [CallActionReceiver], after the decline was written to [CallDeclineLedger]: the
 * task reads its entry there and settles it once the decline went. Allowed in the foreground: the
 * app can come forward between the tap and the start. Not exported: only our own process starts it.
 */
class AnchatCallDeclineTaskService : HeadlessJsTaskService() {

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
    val callId = intent?.getStringExtra(EXTRA_CALL_ID)
    if (callId.isNullOrBlank()) {
      Log.e(TAG, "task not started: the intent names no call")
      stopSelf()
      return null
    }
    // Before JS can run: an app start that comes meanwhile leaves this decline to the task.
    CallDeclineLedger.taskStarted(this, callId)
    val data = Arguments.createMap().apply { putString("call_id", callId) }
    Log.i(TAG, "starting headless task $TASK_NAME")
    return HeadlessJsTaskConfig(TASK_NAME, data, TASK_TIMEOUT_MS, true)
  }

  companion object {
    const val TAG = "AnchatCallDecline"

    /** The task's name in AppRegistry (registerHeadlessTask, the app's entry file). */
    const val TASK_NAME = "AnchatCallDecline"

    /**
     * How long Android lets the task hold the process: the JS side spends 25 s of it on the
     * decline (HEADLESS_DECLINE_BUDGET_MS), so a stack it built still shuts down inside it.
     */
    const val TASK_TIMEOUT_MS = 30_000L

    const val EXTRA_CALL_ID = "anchat_decline_call_id"

    /**
     * Start the task for the decline of [callId], already in the ledger. The CPU is held from
     * here (React Native's own wake lock for headless tasks, released when the task ends): the
     * screen may go off right after the tap. False when Android refused the start (an OEM's
     * background limit): the entry stays, and the app replays it at its next start or foreground.
     */
    fun start(ctx: Context, callId: String): Boolean {
      val intent = Intent(ctx, AnchatCallDeclineTaskService::class.java).putExtra(EXTRA_CALL_ID, callId)
      return try {
        ctx.startService(intent)
        // Before the receiver returns (React Native's rule for a task started from a broadcast),
        // and only once the start was taken: a refused start holds no lock.
        HeadlessJsTaskService.acquireWakeLockNow(ctx)
        Log.i(TAG, "decline task requested")
        true
      } catch (e: Exception) {
        Log.e(TAG, "decline task could not be started: ${e.javaClass.simpleName}")
        false
      }
    }
  }
}
