package expo.modules.anchatntfy

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log

/**
 * Re-launches the ntfy subscription service after a device reboot so push
 * delivery survives restarts, and after the app is updated: installing an update kills the process and the service with
 * it, and Android does not start it again until the app is opened, so pushes
 * (calls included) stopped arriving until then. MY_PACKAGE_REPLACED is sent to
 * this package alone, and a foreground service may be started from it (it is
 * one of the broadcasts exempt from the Android 12+ background-start ban). Both
 * start the service the same way, under the same check: it only fires if the
 * service's whole config was persisted (server, topic and account: the user is
 * logged in + subscribed; logout clears it); the service reads its config from
 * its sealed records ([PhoneRecords]) when started without intent extras.
 */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val action = intent?.action ?: return
    if (action != Intent.ACTION_BOOT_COMPLETED &&
      action != "android.intent.action.QUICKBOOT_POWERON" &&
      action != Intent.ACTION_MY_PACKAGE_REPLACED
    ) {
      return
    }
    // Behind: the records are loaded, and after an update an earlier build's plaintext is taken
    // in and sealed, without the app being opened.
    PhoneRecords.warm(context)
    // The Play build has no subscription to restart (FCM wakes it, and its
    // manifest does not declare this receiver: plugins/withPushChannel.js).
    if (!BuildChannel.holdsNtfySubscription(context)) return
    // The whole of what the service subscribes with, not the topic alone: a
    // start it would stop at once is not made (NtfyForegroundService.hasSavedConfig).
    if (!NtfyForegroundService.hasSavedConfig(context)) return

    Log.i(TAG, "starting the ntfy service on $action")

    val svc = Intent(context, NtfyForegroundService::class.java).apply {
      this.action = NtfyForegroundService.ACTION_START
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      context.startForegroundService(svc)
    } else {
      context.startService(svc)
    }
  }

  private companion object {
    const val TAG = "AnchatBootReceiver"
  }
}
