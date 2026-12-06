package expo.modules.anchatntfy

import android.content.Intent
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Runs the JS task that reads the wants waiting for this holder account and answers them while
 * the app is NOT in front. Started only by [ArchiveWantsWake.handle]. Allowed
 * in the foreground for the reason [AnchatPrekeysLowTaskService] is: the app can come forward
 * between the check and the start, and a task refused there crashes the app. Shows no
 * notification, ever.
 */
class AnchatArchiveWantsTaskService : HeadlessJsTaskService() {

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
    val userId = intent?.getStringExtra(ArchiveWantsWake.EXTRA_USER_ID)
    if (userId.isNullOrBlank()) {
      Log.e(ArchiveWantsWake.TAG, "task not started: the intent names no account")
      stopSelf()
      return null
    }
    val data = Arguments.createMap().apply { putString("user_id", userId) }
    Log.i(ArchiveWantsWake.TAG, "starting headless task ${ArchiveWantsWake.TASK_NAME}")
    return HeadlessJsTaskConfig(
      ArchiveWantsWake.TASK_NAME,
      data,
      ArchiveWantsWake.TASK_TIMEOUT_MS,
      true,
    )
  }
}
