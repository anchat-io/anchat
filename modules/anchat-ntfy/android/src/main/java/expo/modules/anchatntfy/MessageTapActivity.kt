package expo.modules.anchatntfy

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log

/**
 * Transparent trampoline for a message-notification TAP (mirror of
 * [CallActionActivity]). Android 12+ blocks notification trampolines that start
 * an activity from a receiver/service, so the content-tap PendingIntent must
 * launch an activity DIRECTLY; this one does the native bookkeeping and forwards
 * to MainActivity:
 *
 *   1. persist the tapped conversationId (JS consumes it via
 *      AnchatNtfy.consumePendingMessageTap on cold-start boot),
 *   2. best-effort live event (onMessageTap) when JS is already running,
 *   3. launch MainActivity and finish.
 *
 * Theme.NoDisplay (manifest) requires finish() before onResume — done in
 * onCreate.
 */
class MessageTapActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    try {
      val conversationId = intent?.getStringExtra(MessageNotifications.EXTRA_CONVERSATION_ID) ?: ""
      val messageId = intent?.getStringExtra(MessageNotifications.EXTRA_MESSAGE_ID) ?: ""
      val roomConversationId =
        intent?.getStringExtra(MessageNotifications.EXTRA_ROOM_CONVERSATION_ID) ?: ""
      // Routing type (group_invitation / message_request / ""): carried through so
      // the JS handler routes an invitation tap to /message-requests, not /chat.
      val notifType = intent?.getStringExtra(MessageNotifications.EXTRA_TYPE) ?: ""
      // The account it was posted for: JS refuses the tap when another is signed in.
      val accountId = intent?.getStringExtra(MessageNotifications.EXTRA_ACCOUNT_ID) ?: ""

      // A chat tap carries a conversationId; a system tap (subscription) carries
      // only a routing type. Either is actionable → trampoline it to JS.
      if (conversationId.isNotBlank() || notifType.isNotBlank()) {
        // Warm path: a live JS listener navigates immediately (dispatch returns
        // true). Cold path: no listener yet → stash for consumePendingMessageTap
        // on launch. Stashing ONLY when the live dispatch did not land prevents
        // a warm-handled tap from leaving a pending route that would re-navigate
        // on the next cold start. Mirror of the CallEventBus dispatch contract.
        val dispatched =
          MessageNotifications.dispatchToJs(conversationId, messageId, roomConversationId, notifType, accountId)
        if (!dispatched) {
          MessageNotifications.persistPendingTap(
            this, conversationId, messageId, roomConversationId, notifType, accountId,
          )
        }
      }

      // Reuse the ONE MainActivity (onNewIntent), never spawn a second instance
      // (see AppLaunch — the duplicate-root / "multiple NavigationContainers" bug).
      AppLaunch.mainActivityIntent(this)?.let { startActivity(it) }
    } catch (e: Exception) {
      Log.w("AnchatNtfyMsg", "MessageTapActivity failed: ${e.javaClass.simpleName}")
    } finally {
      finish()
    }
  }
}
