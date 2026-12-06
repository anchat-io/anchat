package expo.modules.anchatntfy

import android.content.Intent
import android.util.Log
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Runs the JS task that counts a device's one-time prekey pool and fills it while
 * the app is NOT in front. The server's wake reaches the ntfy
 * foreground service, which lives in the app's process whether or not the app is
 * open. The task (`AnchatPrekeysLow`, registered in the app's entry file) looks
 * once: through the app's own stack when the app is alive behind (the task is
 * what keeps its timers, and so its socket, running), or through a stack it
 * builds the way a cold start does and tears down.
 *
 * Started only by [PrekeysLowWake.handle], and not with the app in front (the
 * app in front hears the wake itself). The check and the start are not one step,
 * though: the app can come forward between them, or while the JS context is being
 * created, and React Native then throws from the UI thread when a task that is
 * not allowed in the foreground starts — a crash of the app. So the task IS
 * allowed there: it looks all the same, through the app's stack.
 * Shows no notification, ever.
 */
class AnchatPrekeysLowTaskService : HeadlessJsTaskService() {

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
    val userId = intent?.getStringExtra(PrekeysLowWake.EXTRA_USER_ID)
    val deviceId = intent?.getStringExtra(PrekeysLowWake.EXTRA_DEVICE_ID)
    if (userId.isNullOrBlank() || deviceId.isNullOrBlank()) {
      // Said, and no task: a task that does not know whose pool it is would look
      // at nobody's.
      Log.e(PrekeysLowWake.TAG, "task not started: the intent names no account or device")
      // Nothing to run and nothing to wait for: a started service stays up until
      // it stops itself.
      stopSelf()
      return null
    }
    val data = Arguments.createMap().apply {
      putString("user_id", userId)
      putString("device_id", deviceId)
    }
    Log.i(PrekeysLowWake.TAG, "starting headless task ${PrekeysLowWake.TASK_NAME}")
    return HeadlessJsTaskConfig(
      PrekeysLowWake.TASK_NAME,
      data,
      PrekeysLowWake.TASK_TIMEOUT_MS,
      true,
    )
  }
}
