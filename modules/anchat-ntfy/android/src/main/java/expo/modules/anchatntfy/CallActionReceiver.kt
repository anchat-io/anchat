package expo.modules.anchatntfy

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.UserManager
import android.util.Log

/**
 * Decline action for the incoming-call notification. A broadcast (not an
 * activity) because decline must not open the app; receivers are exempt from
 * the notification-trampoline restriction as long as they don't start
 * activities — and this one doesn't.
 *
 * The local part is done here at once, whatever runs: the notification and its
 * ring go, the call id is marked cancelled (no re-ring from a retransmitted
 * invite), and the launch's keyguard grant ends. The caller hears the decline
 * from the account's JavaScript, which may not be running: the decline is
 * written to [CallDeclineLedger] first, then the headless task
 * [AnchatCallDeclineTaskService] is started to send it — one path, whether the
 * app's JavaScript is alive or not (alive behind, its timers are stopped until a
 * task runs). An entry the task could not settle stays for the next start of the
 * task or of the app.
 *
 * Before the phone's first unlock nothing can be written or sent (credential
 * storage is locked, and no ring was opened): the decline is local only.
 */
class CallActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    try {
      val callId = intent.getStringExtra(CallNotifications.EXTRA_CALL_ID) ?: return
      val payload = intent.getStringExtra(CallNotifications.EXTRA_PAYLOAD) ?: ""
      CallNotifications.markCancelled(callId)
      CallNotifications.cancel(context, callId)
      // Declined: a launch for the ring (opened, then declined from the shade) holds nothing,
      // and its keyguard grant goes with it. Only this call's.
      KeyguardCallGrant.clear(callId, "declined")
      if (payload.isBlank()) {
        Log.w(TAG, "decline local only: the notification carried no ring")
        return
      }
      val um = context.getSystemService(Context.USER_SERVICE) as UserManager
      if (!um.isUserUnlocked) {
        Log.w(TAG, "decline local only: the phone has not been unlocked since boot")
        return
      }
      // An Open or Accept of this ring persisted for the app's next start is spent.
      CallNotifications.clearPendingIfMatches(context, callId)
      // The record first, then the task that sends it: a process that dies between them
      // leaves the record for the next start.
      if (!CallDeclineLedger.record(context, callId, payload)) return
      AnchatCallDeclineTaskService.start(context, callId)
      Log.i(TAG, "decline recorded")
    } catch (e: Exception) {
      Log.w(TAG, "CallActionReceiver failed: ${e.javaClass.simpleName}")
    }
  }

  private companion object {
    const val TAG = "AnchatNtfyCall"
  }
}
