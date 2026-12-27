package expo.modules.anchatfcm

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import expo.modules.anchatntfy.WakeDispatch
import expo.modules.anchatntfy.WakeTransport

/**
 * The Google Play build's push transport ("FCM
 * leg"). The gateway sends a DATA-ONLY, high-priority FCM message whose `data`
 * holds one entry, `wake`: the exact JSON string an ntfy message body carries in
 * the APK. This service hands that string to [WakeDispatch], the same dispatch an
 * ntfy line gets, and decides nothing else: what a wake becomes (a notification
 * named from the directory, a ring, a headless task) is not a transport's.
 *
 * The wake travels as ONE string on purpose: FCM data is a flat map of strings,
 * and a wake has booleans and integers (`silent`, `hasVideo`, `badge`,
 * `timestamp`) that would arrive as text if they were spread over the map.
 *
 * The Android system starts this service for each message and gives
 * `onMessageReceived` a short time to return; nothing here waits. A wake that
 * needs the app's JavaScript starts a headless task service of its own
 * (DepositWake, PrekeysLowWake), which a high-priority message permits from the
 * background.
 */
class AnchatFcmService : FirebaseMessagingService() {

  override fun onCreate() {
    super.onCreate()
    WakeDispatch.ensureChannels(this)
    // Behind: the records a wake reads (the account signed in first) are loaded while FCM hands
    // the message over, not on its way.
    WakeDispatch.warmRecords(this)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    val wake = message.data[DATA_KEY_WAKE]
    if (wake.isNullOrEmpty()) {
      // Not ours, or a server that spread the wake over the map: said and
      // dropped. The keys are logged, never the values.
      Log.w(TAG, "fcm message dropped: its data has no \"$DATA_KEY_WAKE\" (keys=${message.data.keys})")
      return
    }
    // The ntfy subscription exists only for a signed-in account (its service
    // refuses to start without one), so a wake never arrives there with nobody
    // signed in. An FCM token outlives a logout until it is deleted, so here it
    // can: such a wake is nobody's on this device.
    if (WakeDispatch.activeUser(this).isNullOrBlank()) {
      Log.i(TAG, "fcm wake dropped: no account is signed in on this device")
      return
    }
    // The server sends every wake at high priority: that is what lets a wake
    // start a headless task from the background and what passes Doze. FCM may
    // deliver it as normal when it judges the app's high-priority messages do
    // not reach the user, and then the task cannot be started. Said by name, so
    // a late wake in a log is told apart from one that never came.
    if (message.priority != message.originalPriority) {
      Log.w(TAG, "fcm message deprioritized: sent=${message.originalPriority} delivered=${message.priority} (1 is high, 2 is normal)")
    }
    try {
      WakeDispatch.handle(this, WakeTransport.FCM, wake, message.messageId ?: "")
    } catch (e: Exception) {
      // A malformed wake or a notification-post failure: said, and the next
      // message is handled on its own.
      Log.w(TAG, "fcm wake failed: ${e.javaClass.simpleName}")
    }
  }

  override fun onNewToken(token: String) {
    // The token itself is a credential for this device's push: never logged.
    val heard = FcmTokenBus.dispatch(token)
    Log.i(TAG, "fcm token replaced (js listening=$heard)")
  }

  private companion object {
    const val TAG = "AnchatFcm"

    /** The one entry of an FCM data message this app reads. */
    const val DATA_KEY_WAKE = "wake"
  }
}
