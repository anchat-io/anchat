package expo.modules.anchatbackgroundtask

import android.content.Context
import android.content.Intent
import android.util.Log
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID

/**
 * AnchatBackgroundTaskModule — Android's counterpart of the iOS background task:
 * time to finish work already on its way when the app leaves the screen.
 *
 * Android does not suspend the process at once, but React Native stops JS timers
 * while the host is paused and no headless task runs (JavaTimerManager). Every
 * wait the outbox makes is a timer — a debounced pass, the drain's poll, the
 * socket's reconnect — so a row queued a moment after Home sat until the app was
 * opened again. A headless JS task keeps the timers running for as long as it
 * lasts, and its service keeps the process from being cached and frozen.
 *
 * `begin` starts [AnchatBackgroundTimeService] with the id it returns; the JS
 * side ends the task by that id (`endBackgroundTime`), and the service stops
 * when its last task ends. Android bounds it too: the task's own timeout, and
 * the refusal to start a service once the app has been in the background for a
 * while, which rejects here as iOS's refusal does.
 */
class AnchatBackgroundTaskModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AnchatBackgroundTask")

    AsyncFunction("begin") { name: String ->
      val id = UUID.randomUUID().toString()
      val intent = Intent(context, AnchatBackgroundTimeService::class.java)
        .putExtra(AnchatBackgroundTimeService.EXTRA_ID, id)
        .putExtra(AnchatBackgroundTimeService.EXTRA_NAME, name)
      try {
        context.startService(intent)
      } catch (e: Exception) {
        // Android's background-start limits: the app has been behind too long.
        Log.w(AnchatBackgroundTimeService.TAG, "no background time for $name: ${e.message}")
        throw CodedException("E_BG_DENIED", "Android granted no background time for $name", e)
      }
      id
    }
  }
}
