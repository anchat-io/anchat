package expo.modules.anchatntfy

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Decline action for the incoming-call notification. A broadcast (not an
 * activity) because decline must not open the app; receivers are exempt from
 * the notification-trampoline restriction as long as they don't start
 * activities — and this one doesn't.
 *
 * When JS is alive the dispatched event lets CallKeepService.android send the
 * proper WS reject (real SIP-decline semantics). When JS is dead, the local
 * suppression below is the whole behavior: notification dismissed + callId
 * marked cancelled (no re-ring from a retransmitted invite), and the caller
 * times out as NO_ANSWER after the 30s ring window. Full reject-from-killed
 * arrives with the ConnectionService workstream — documented limitation, not
 * a silent fallback.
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
      if (payload.isNotBlank()) {
        CallNotifications.dispatchToJs(CallNotifications.ACTION_DECLINE, payload)
      }
      Log.i("AnchatNtfyCall", "decline handled callId=$callId")
    } catch (e: Exception) {
      Log.w("AnchatNtfyCall", "CallActionReceiver failed: ${e.message}")
    }
  }
}
