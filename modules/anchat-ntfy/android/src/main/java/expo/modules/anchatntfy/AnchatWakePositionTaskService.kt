package expo.modules.anchatntfy

import android.content.Intent
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Runs the JS task that reads an account wake's item at its position on the account's own feed
 * ([PositionWake]) and posts it through [WakeComposer] (`postResolvedWake`).
 * Started by [PositionWake.handle] alone; allowed in the foreground (the task runs on the app's
 * live stack there).
 */
class AnchatWakePositionTaskService : HeadlessJsTaskService() {

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
    val userId = intent?.getStringExtra(PositionWake.EXTRA_USER_ID)
    val wake = intent?.getStringExtra(PositionWake.EXTRA_WAKE)
    if (userId.isNullOrBlank() || wake.isNullOrBlank()) {
      Log.e(PositionWake.TAG, "task not started: the intent names no account or no wake")
      stopSelf()
      return null
    }
    val data = Arguments.createMap().apply {
      putString("user_id", userId)
      putString("wake", wake)
    }
    Log.i(PositionWake.TAG, "starting headless task ${PositionWake.TASK_NAME}")
    WakeTimeline.mark(WakeTimeline.TASK_SERVICE_STARTED)
    return HeadlessJsTaskConfig(PositionWake.TASK_NAME, data, PositionWake.TASK_TIMEOUT_MS, true)
  }

  /**
   * The task ended. A wake whose task posted a notification closed its timeline at the post; one
   * that posted nothing closes it here ([WakeTimeline]).
   */
  override fun onHeadlessJsTaskFinish(taskId: Int) {
    super.onHeadlessJsTaskFinish(taskId)
    WakeTimeline.end("task_end_nothing_posted")
  }

  /** Every task ended: a security alert none of them settled is posted now. */
  override fun onDestroy() {
    SecurityAlertOwed.flushAll()
    super.onDestroy()
  }
}
