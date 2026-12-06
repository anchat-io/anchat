package expo.modules.anchatntfy

import android.content.Intent
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Runs the JS task that pulls and opens this device's mailbox while the app is
 * NOT in front, on the server's `deposit` wake: the APK's
 * counterpart of the iOS notification service extension. The task
 * (`AnchatMailboxDeposit`, registered in the app's entry file) pulls once and
 * posts the notifications the opened deposits are owed: through the app's own
 * stack when the app is alive behind (the task is what keeps its timers, and so
 * its socket, running), or through a stack it builds the way a cold start does
 * and tears down.
 *
 * Started only by [DepositWake.handle], and not with the app in front. The app
 * can come forward between the check and the start, so the task IS allowed in
 * the foreground: it pulls all the same, and a pull made in front posts nothing.
 */
class AnchatMailboxTaskService : HeadlessJsTaskService() {

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
    val userId = intent?.getStringExtra(DepositWake.EXTRA_USER_ID)
    if (userId.isNullOrBlank()) {
      Log.e(DepositWake.TAG, "task not started: the intent names no account")
      stopSelf()
      return null
    }
    val data = Arguments.createMap().apply { putString("user_id", userId) }
    Log.i(DepositWake.TAG, "starting headless task ${DepositWake.TASK_NAME}")
    WakeTimeline.mark(WakeTimeline.TASK_SERVICE_STARTED)
    return HeadlessJsTaskConfig(DepositWake.TASK_NAME, data, DepositWake.TASK_TIMEOUT_MS, true)
  }

  /**
   * The task ended. A wake whose task posted a notification closed its timeline at the post; one
   * that posted nothing closes it here ([WakeTimeline]).
   */
  override fun onHeadlessJsTaskFinish(taskId: Int) {
    super.onHeadlessJsTaskFinish(taskId)
    WakeTimeline.end("task_end_nothing_posted")
  }
}
