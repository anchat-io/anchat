package expo.modules.anchatntfy

import android.app.Activity
import android.app.NotificationManager
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.util.Rational
import androidx.activity.ComponentActivity
import androidx.core.app.PictureInPictureModeChangedInfo
import androidx.core.util.Consumer
import androidx.lifecycle.Lifecycle
import com.facebook.react.bridge.ReactContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

/**
 * AnchatNtfy — Expo native module bridging JS <-> the Android ntfy foreground
 * service. Android-only (registered in expo-module.config.json). The async
 * functions mirror src/AnchatNtfy.types.ts. Call-push events from native
 * (foreground service / notification actions) reach JS through the
 * "onCallPush" event, registered on the CallEventBus while this module
 * instance is alive.
 */
class AnchatNtfyModule : Module() {

  class StartConfig : Record {
    @Field var baseUrl: String = ""
    @Field var topic: String = ""
    @Field var appName: String = "AnChat"
    /** The account the topic belongs to: recorded with it, as the active account. */
    @Field var userId: String = ""
  }

  /**
   * `postOpenedMessage`'s arguments, as one record: Expo's AsyncFunction takes at
   * most eight positional arguments, and the post carries ten.
   */
  class OpenedMessage : Record {
    @Field var recipientUserId: String = ""
    @Field var conversationId: String = ""
    @Field var messageId: String = ""
    @Field var kind: String = ""
    @Field var roomConversationId: String = ""
    @Field var senderUserId: String = ""
    @Field var personName: String = ""
    @Field var groupName: String = ""
    @Field var roomName: String = ""
    @Field var update: Boolean = false
  }

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AnchatNtfy")

    Events(
      "onCallPush",
      "onMessageTap",
      "onPipModeChanged",
      "onAppVisibility",
      "onPrekeysLow",
      "onDepositWake",
      "onCallTick",
      "onCallLaunchChanged",
      "onKeyguardChanged",
      "onCallTaskRemoved",
      "onOpenedLink",
      "onSystemCall",
    )

    // The call told to the system's call stack (CallTelecom): a phone call in progress is held
    // while an AnChat call is answered or placed. The bridge carries a counter the JavaScript
    // mints per call (the token), the call's kind, two booleans and the words below — no id.
    Function("systemCallSupported") {
      CallTelecom.supported(context)
    }
    Function("systemCallOtherCallLive") {
      CallTelecom.otherCallLive(context)
    }
    // The app's own audio starts or ends a call of ours: synchronous, so it is set before the
    // audio starts and the ring never reads that call's mode as another call's.
    Function("systemCallAppAudio") { on: Boolean ->
      CallTelecom.appAudio(on)
    }
    AsyncFunction("systemCallBegin") {
        token: Int, kind: String, video: Boolean, speaker: Boolean, otherCallLive: Boolean, promise: Promise ->
      CallTelecom.begin(context, token, kind, video, speaker, otherCallLive) { word -> promise.resolve(word) }
    }
    AsyncFunction("systemCallActive") { token: Int, promise: Promise ->
      CallTelecom.active(token) { active -> promise.resolve(active) }
    }
    AsyncFunction("systemCallSpeaker") { token: Int, on: Boolean ->
      CallTelecom.speaker(token, on)
    }
    AsyncFunction("systemCallRingback") { token: Int, on: Boolean ->
      CallTelecom.ringback(token, on)
    }
    AsyncFunction("systemCallUnmute") { token: Int ->
      CallTelecom.unmute(token)
    }
    AsyncFunction("systemCallEnd") { token: Int, cause: String, tone: String ->
      CallTelecom.end(token, cause, tone)
    }
    AsyncFunction("systemCallEndAny") { why: String ->
      CallTelecom.closeAny(why)
    }
    OnStartObserving("onSystemCall") {
      CallTelecom.listener = { event -> this@AnchatNtfyModule.sendEvent("onSystemCall", event) }
    }
    OnStopObserving("onSystemCall") {
      CallTelecom.listener = null
    }

    // A link another app opened AnChat with (LinkReceiveActivity): taken once, from memory.
    Function("takePendingOpenedLink") {
      PendingLink.take()
    }
    OnStartObserving("onOpenedLink") {
      PendingLink.listener = {
        this@AnchatNtfyModule.sendEvent("onOpenedLink", emptyMap<String, Any>())
      }
    }
    OnStopObserving("onOpenedLink") {
      PendingLink.listener = null
    }

    // The task swiped away during a call (CallMediaForegroundService.onTaskRemoved).
    OnStartObserving("onCallTaskRemoved") {
      CallTaskRemoved.listener = {
        this@AnchatNtfyModule.sendEvent("onCallTaskRemoved", emptyMap<String, Any>())
      }
    }
    OnStopObserving("onCallTaskRemoved") {
      CallTaskRemoved.listener = null
    }

    // Process-level visibility for the app lock (AppVisibility): observed from
    // module creation so the value is right whenever JS first asks.
    OnCreate {
      val app = context.applicationContext as android.app.Application
      AppVisibility.start(app, appContext.currentActivity)
      // The keyguard's state, a fact the App Lock's cover reads (KeyguardState).
      KeyguardState.start(app)
      // The app's JavaScript posts too (an opened deposit, a ring that came over
      // the socket), and in a Play build that may be before any push arrived:
      // the channels cannot wait for a transport's service to create them.
      WakeDispatch.ensureChannels(app)
      // A wake after this is not one the process was started for ([WakeTimeline]).
      WakeTimeline.jsStarted = true
      // Behind: the sealed records are loaded (an earlier build's plaintext taken in and sealed)
      // and the expired ones go, so no later read on the main thread opens one.
      PhoneRecords.warm(app)
      // The activity a system-owned call keeps the screen on for.
      CallTelecom.activity = { appContext.currentActivity }
    }

    // One step of a wake's way to its notification is done ([WakeTimeline], the
    // JavaScript's marks: src/infrastructure/notify/wakeMark.ts). Synchronous, so the time is the
    // step's; a no-op while no wake's timeline is open. Never throws: a measurement.
    Function("wakeMark") { name: String ->
      WakeTimeline.mark(name)
    }

    // Read, not only heard: a JS listener attaching late, or one that missed an
    // event, asks for the current value.
    Function("isAppVisible") {
      AppVisibility.visible
    }

    // Bus registration tracks JS SUBSCRIBER lifetime, not module lifetime:
    // OnCreate runs at React-context creation, seconds before
    // CallKeepService.android attaches its listener — registering there made
    // CallEventBus.dispatch() return true while sendEvent dropped into zero
    // subscribers, silently swallowing foreground invites (the notification
    // fallback was suppressed too). With OnStartObserving/OnStopObserving the
    // bus is non-null exactly while a JS listener exists, which is the
    // invariant CallNotifications.handleInvite relies on.
    //
    // PER EVENT. The name-less OnStartObserving/OnStopObserving run for EVERY
    // event (expo-modules-core 3: AllEventsFilter), so the last listener of any
    // one event going away — the PiP listener at the end of a call — used to
    // null every bus at once: foreground call invites stopped reaching JS, and
    // the app lock stopped hearing that the app left. Each bus now follows its
    // own event's listeners, and nothing else.
    OnStartObserving("onCallPush") {
      CallEventBus.listener = { event, payload ->
        this@AnchatNtfyModule.sendEvent("onCallPush", mapOf("event" to event, "payload" to payload))
      }
    }
    OnStopObserving("onCallPush") {
      CallEventBus.listener = null
    }

    // The call launch the App Lock waits on (CallLaunch): read at any time, and heard on every
    // change while a JS listener exists.
    OnStartObserving("onCallLaunchChanged") {
      CallLaunch.listener = {
        this@AnchatNtfyModule.sendEvent("onCallLaunchChanged", emptyMap<String, Any>())
      }
    }
    OnStopObserving("onCallLaunchChanged") {
      CallLaunch.listener = null
    }
    Function("pendingCallLaunch") {
      val p = CallLaunch.current(System.currentTimeMillis()) ?: return@Function null
      mapOf("callId" to p.callId, "untilMs" to p.untilMs.toDouble())
    }
    // JS's replay of the persisted action settled the launch of `callId`: seated (the grant
    // passes to the call), or not (the grant goes). Another call's launch is untouched.
    AsyncFunction("settleCallLaunch") { callId: String, seated: Boolean ->
      CallLaunch.settle(callId, seated)
    }

    // The keyguard's state (KeyguardState): read at any time, asked of the system each time, and
    // heard on every change while a JS listener exists.
    Function("isKeyguardLocked") {
      KeyguardState.locked(context)
    }
    OnStartObserving("onKeyguardChanged") {
      KeyguardState.listener = { locked ->
        this@AnchatNtfyModule.sendEvent("onKeyguardChanged", mapOf("locked" to locked))
      }
    }
    OnStopObserving("onKeyguardChanged") {
      KeyguardState.listener = null
    }

    // Message-tap deep-link bus — same subscriber-lifetime invariant as the
    // call bus: non-null exactly while a JS listener exists, so a true dispatch
    // from MessageTapActivity means JS received it (warm path) and no pending
    // route is stashed.
    OnStartObserving("onMessageTap") {
      MessageEventBus.listener = { event, payload ->
        this@AnchatNtfyModule.sendEvent("onMessageTap", mapOf("event" to event, "payload" to payload))
      }
    }
    OnStopObserving("onMessageTap") {
      MessageEventBus.listener = null
    }

    // The server's low-prekey-pool wake: its own bus, non-null exactly
    // while a JS listener exists, so a true dispatch means the running account
    // stack heard it and no headless task is needed.
    OnStartObserving("onPrekeysLow") {
      PrekeysLowBus.listener = { payload ->
        this@AnchatNtfyModule.sendEvent("onPrekeysLow", mapOf("payload" to payload))
      }
    }
    OnStopObserving("onPrekeysLow") {
      PrekeysLowBus.listener = null
    }

    // The deposit wake: a live listener is the running stack pulling its
    // mailbox; with none, DepositWake starts the headless task instead.
    OnStartObserving("onDepositWake") {
      DepositWakeBus.listener = { payload ->
        this@AnchatNtfyModule.sendEvent("onDepositWake", mapOf("payload" to payload))
      }
    }
    OnStopObserving("onDepositWake") {
      DepositWakeBus.listener = null
    }

    // A message opened from the mailbox is owed a notification: composed like a
    // `message.new` wake (names from the directory, never the text).
    // An empty messageId is a DM request (it carries no message).
    AsyncFunction("postOpenedMessage") { m: OpenedMessage ->
      DepositWake.postMessage(context, m.recipientUserId, m.conversationId, m.messageId, m.kind, m.roomConversationId, m.senderUserId, m.personName, m.groupName, m.roomName, m.update)
    }

    // An account wake whose item the app read at its position (`PositionWake`,
    // `wakePosition.ts`), handed back as the wake it came as with the ids merged in (or as it
    // came, when the item could not be read: the generic wording). Composed as a server wake:
    // the directory's names and the mute, never an opened row's (`fromOpenedRow` false), and
    // only for the account the JS read it for, passed beside the wake, never read from it.
    AsyncFunction("postResolvedWake") { recipientUserId: String, wakeJson: String ->
      val env = WakeComposer.parse(wakeJson)
        ?: throw IllegalArgumentException("postResolvedWake: not a wake envelope")
      WakeDispatch.ensureChannels(context)
      // A security alert keeps its push's id, as the native composition does: a redelivered wake
      // replaces its notification instead of adding one.
      val alertNtfyId = if (env.optString("type") == WakeComposer.TYPE_SECURITY_ALERT) {
        SecurityAlertOwed.ntfyIdOf(recipientUserId, env.optLong(PositionWake.KEY_POSITION, 0L))
      } else null
      WakeComposer.handle(
        context, recipientUserId, env, wakeJson, alertNtfyId ?: "", WakeDispatch.appName(context),
        WakeDispatch.activeUser(context), WakeDispatch.nextNotificationId(),
      )
      // A security alert the task posted is owed no longer. After the post: a post that
      // threw leaves it owed, and the deadline posts it ([SecurityAlertOwed]).
      if (env.optString("type") == WakeComposer.TYPE_SECURITY_ALERT) {
        SecurityAlertOwed.settle(recipientUserId, env.optLong(PositionWake.KEY_POSITION, 0L))
      }
    }

    // The task read the device at a security alert's position and it is the one this
    // phone's QR link approves (`isOwnLinkJoinAlert`): the owner's own act, on screen, so the alert
    // is owed no longer and nothing is posted. Every other alert is posted (`postResolvedWake`), and
    // one the task never settles is posted at the deadline.
    AsyncFunction("dropOwnLinkAlert") { recipientUserId: String, position: Double ->
      val settled = SecurityAlertOwed.settle(recipientUserId, position.toLong())
      Log.i(PositionWake.TAG, "security_alert not posted: the own link's join (owed=$settled)")
    }

    // The messages of the account's feed caught up between the last position
    // this phone told and the wake's, oldest first, each judged as a server wake; the newest `max`
    // shown are posted, the rest summed up in one ([WakeComposer.postFeedWakes]).
    AsyncFunction("postFeedWakes") { recipientUserId: String, wakesJson: String, max: Int ->
      val array = org.json.JSONArray(wakesJson)
      val wakes = (0 until array.length()).map { i ->
        WakeComposer.parse(array.getJSONObject(i).toString())
          ?: throw IllegalArgumentException("postFeedWakes: item $i is not a wake envelope")
      }
      WakeDispatch.ensureChannels(context)
      val out = WakeComposer.postFeedWakes(
        context, recipientUserId, wakes, WakeDispatch.appName(context),
        WakeDispatch.activeUser(context), max,
      )
      mapOf("posted" to out.posted, "summarized" to out.summarized, "held" to out.held)
    }

    OnStartObserving("onAppVisibility") {
      AppVisibility.setListener { visible ->
        this@AnchatNtfyModule.sendEvent("onAppVisibility", mapOf("visible" to visible))
      }
    }
    OnStopObserving("onAppVisibility") {
      AppVisibility.setListener(null)
    }

    // Drop the PiP-mode listener's hard Activity reference on module teardown so
    // a destroyed Activity isn't retained (the listener isn't lifecycle-scoped).
    OnDestroy {
      unregisterPipListener()
      CallTicker.stop()
      // No system call outlives the JavaScript that owns it.
      CallTelecom.listener = null
      CallTelecom.activity = { null }
      CallTelecom.appAudio(false)
      CallTelecom.closeAny("module_destroy")
    }

    // The over-keyguard grant is native state projected by MainActivity's own lifecycle
    // (KeyguardCallGrant, AnchatNtfyPackage): nothing is parked here for a later resume.
    OnActivityEntersForeground {
      // Foreground flag for the dispatch's notification suppression.
      WakeDispatch.appForeground = true
      KeyguardState.recheck()
    }

    // Clear the foreground flag so a message that arrives while backgrounded is
    // posted as a notification (only the ON-SCREEN chat is suppressed, and only
    // while actually foreground).
    OnActivityEntersBackground {
      WakeDispatch.appForeground = false
      KeyguardState.recheck()
    }

    AsyncFunction("start") { config: StartConfig ->
      if (config.baseUrl.isBlank() || config.topic.isBlank() || config.userId.isBlank()) {
        throw IllegalArgumentException("AnchatNtfy.start requires baseUrl, topic and userId")
      }
      // Push follows the build's channel: the Play build is woken by FCM and its
      // manifest declares no ntfy service. Its JS never asks (src/channels/play);
      // a build that does was bundled for another channel, and is told so.
      if (!BuildChannel.holdsNtfySubscription(context)) {
        throw IllegalStateException(
          "AnchatNtfy.start: this build's channel is \"${BuildChannel.of(context)}\"; the ntfy subscription is the direct build's",
        )
      }
      val intent = Intent(context, NtfyForegroundService::class.java).apply {
        action = NtfyForegroundService.ACTION_START
        putExtra(NtfyForegroundService.EXTRA_BASE_URL, config.baseUrl)
        putExtra(NtfyForegroundService.EXTRA_TOPIC, config.topic)
        putExtra(NtfyForegroundService.EXTRA_APP_NAME, config.appName)
        putExtra(NtfyForegroundService.EXTRA_USER_ID, config.userId)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
      // Return Unit explicitly: startForegroundService/startService return a
      // ComponentName, which Expo cannot serialize back to JS ("Unknown type:
      // ComponentName") and would reject the promise even though the service
      // started fine.
      Unit
    }

    AsyncFunction("stop") {
      // Only signal the service when it is actually running, so we never spin up
      // a throwaway instance just to stop it. Always clear the persisted config
      // so BootReceiver won't resurrect the subscription after logout.
      if (NtfyForegroundService.isRunning) {
        val intent = Intent(context, NtfyForegroundService::class.java).apply {
          action = NtfyForegroundService.ACTION_STOP
        }
        context.startService(intent)
      }
      NtfyForegroundService.clearConfig(context)
    }

    AsyncFunction("isRunning") {
      NtfyForegroundService.isRunning
    }

    // Record the currently-active account's internal userId so the dispatch
    // (WakeDispatch, whichever transport feeds it) can drop a background wake
    // whose tag maps to a different account on this device (multi-account guard; no wake names an account), and open that account's
    // notification directory.
    // Pass null/"" to clear (logout). Sealed before the promise resolves (PhoneRecords).
    AsyncFunction("setActiveUser") { userId: String? ->
      WakeDispatch.setActiveUser(context, userId)
    }

    // Record the conversation the user is currently viewing (ChatScreen), or null
    // when no chat is open. The dispatch suppresses a message
    // notification whose conversationId matches while the app is foreground — the Android counterpart of the iOS in-app suppression. In-memory
    // only (see WakeDispatch.activeConversationId): it is meaningless
    // once the process dies, so it must NOT be persisted.
    AsyncFunction("setActiveConversation") { conversationId: String? ->
      WakeDispatch.activeConversationId = conversationId?.ifBlank { null }
    }

    // Dismiss all message notifications (NOT the ongoing foreground-service one, not a
    // ring) so the launcher unread badge clears once the user has seen the app. Called
    // from JS when the app comes to foreground. Both message channels, and said with
    // its count: every path that removes a posted message notification logs (a notification gone with no line saying who took it).
    AsyncFunction("clearMessageNotifications") {
      MessageNotifications.dismissMessageNotifications(context, "app came to the foreground")
    }

    // Take down ONE chat's message notifications (rooms of a group included): the
    // account read it on another device and this device's pull applied the read
    // (`ownReadLanded.ts`). Logged with the count, like every removal.
    AsyncFunction("dismissConversationNotifications") { conversationId: String ->
      MessageNotifications.dismissConversationNotifications(context, conversationId, "read on another device")
    }

    // Take down the message notifications of the given types (requests, invitations and join
    // requests, once the Requests inbox is seen): their tap opens that inbox, never a chat, so no
    // chat's opening removes them. Logged with the types and the count, like every removal.
    AsyncFunction("dismissTypeNotifications") { types: List<String> ->
      MessageNotifications.dismissTypeNotifications(context, types.toSet(), "requests inbox seen")
    }

    // Read-and-clear the persisted notification action (Accept / open / decline
    // + the full call payload). CallKeepService.android consumes this once at
    // init: the payload seats the call and action=="accept" answers it — the
    // Android analogue of iOS pendingAnswerCallUUID, minus the cross-time
    // stash (payload travels WITH the action).
    AsyncFunction("consumePendingCallAction") {
      val pending = CallNotifications.consumePendingAction(context) ?: return@AsyncFunction null
      mapOf("action" to pending.first, "payload" to pending.second, "ts" to pending.third)
    }

    // The notification's Declines still owed to their callers (CallDeclineLedger), oldest
    // first: read by the decline task, by the call manager at its seat (marked declined before
    // it judges an invite) and by the app at every start and foreground (each entry replayed).
    AsyncFunction("callDeclines") {
      CallDeclineLedger.list(context).map {
        mapOf("callId" to it.callId, "payload" to it.payload, "at" to it.at.toDouble(), "ran" to it.ran)
      }
    }

    // The decline of `callId` went, or the server settled the call otherwise: forgotten.
    AsyncFunction("settleCallDecline") { callId: String ->
      CallDeclineLedger.settle(context, callId)
    }

    // An account leaves this phone: its declines go with it (CallDeclineLedger.erase). With
    // `accountId` null, the launch sweep: only the declines of accounts not in `keepAccountIds`.
    AsyncFunction("eraseCallDeclines") { accountId: String?, keepAccountIds: List<String>? ->
      CallDeclineLedger.erase(context, accountId, keepAccountIds)
    }

    // An account leaves this phone: what its rings, taps and pushes left here goes with it
    // (PhoneRecords.erase). With `accountId` null, the launch sweep: only what belongs to accounts
    // not in `keepAccountIds`.
    AsyncFunction("erasePhoneRecords") { accountId: String?, keepAccountIds: List<String>? ->
      PhoneRecords.erase(context, accountId, keepAccountIds)
    }

    // The newest position of the account's own feed this phone told a notification of (null:
    // none recorded), and its advance (never back): a sealed record of the phone ([FeedTold]),
    // erased with its account (PhoneRecords.erase).
    AsyncFunction("feedToldThrough") { accountId: String ->
      FeedTold.toldThrough(context, accountId)
    }
    AsyncFunction("advanceFeedToldThrough") { accountId: String, seq: Long ->
      FeedTold.advance(context, accountId, seq)
    }

    // Post the incoming-call full-screen-intent for a call that arrived over WS
    // while the app was alive in the background (no ntfy push fires then). JS
    // (CallKeepService.android) calls this from the incoming-ring path when
    // backgrounded; foreground keeps the in-app overlay.
    AsyncFunction("presentIncomingCall") { payloadJson: String ->
      CallNotifications.presentIncoming(context, payloadJson)
    }

    // Start the camera/microphone foreground service so a call's mic (and
    // camera, for video) keeps capturing while the app is backgrounded —
    // Android 14+ kills bg capture without a matching-typed FGS. Called from
    // CallKeepService.android at media init (app is foregrounded then) and on
    // foreground video-resume to upgrade the type. Idempotent: re-starting with
    // a new `video` flag re-runs startForeground with the updated type.
    AsyncFunction("startCallMediaService") { video: Boolean ->
      CallMediaForegroundService.start(context, video)
    }

    // Stop the call-media foreground service on call end.
    AsyncFunction("stopCallMediaService") {
      CallMediaForegroundService.stop(context)
      Unit
    }

    // Read-and-clear the conversation a message notification tap stashed on a
    // cold-start boot (the warm path delivers via the onMessageTap event
    // instead). The JS deep-link handler consumes this once at launch and
    // navigates to /chat/<conversationId>. Mirror of consumePendingCallAction.
    AsyncFunction("consumePendingMessageTap") {
      val pending = MessageNotifications.consumePendingTap(context) ?: return@AsyncFunction null
      mapOf(
        "conversationId" to pending.conversationId,
        "messageId" to pending.messageId,
        "roomConversationId" to pending.roomConversationId,
        "type" to pending.type,
        "accountId" to pending.accountId,
        "ts" to pending.ts,
      )
    }

    // Dismiss the incoming-call notification for a callId and suppress
    // re-rings from late invite retransmits. Backs reportCallEnded on the
    // Android CallKeepService — including CallManager's unconditional
    // ghost-ring dismissal when it drops a cancelled/stale invite.
    AsyncFunction("cancelCallNotification") { callId: String ->
      CallNotifications.markCancelled(callId)
      CallNotifications.cancel(context, callId)
      // A persisted Accept/Decline for a call JS has just dismissed is spent:
      // replayed on the next cold start it would answer a call that is over,
      // or that the caller was told was busy. (The notification's own Accept
      // cancels through CallNotifications.cancel directly, before JS has seen
      // it, and keeps its copy.)
      CallNotifications.clearPendingIfMatches(context, callId)
      Unit
    }

    // Stop the active incoming-call ring + dismiss its notification, whichever
    // call owns it. The native ring (CallRingtonePlayer) is started when the FSI
    // notification is posted (backgrounded/locked) or by startIncomingCallRing;
    // the overlay-accept path leaves RINGING in JS without going through any
    // cancel() chokepoint, so JS calls this to stop it.
    AsyncFunction("stopIncomingCallRing") {
      CallNotifications.stopActiveRing(context)
    }

    // Start the incoming-call ring directly (no notification). This is the SINGLE
    // ring source for JS-alive paths (foreground in-app overlay AND
    // backgrounded-but-alive), so the audio driver no longer layers an
    // InCallManager ring on top — that double source let the OS duck/stop the
    // (focus-less) native player and Vibration.cancel() cross-killed its
    // vibration ("rings once then silent"). Never double-rings: while the player
    // rings (the killed/Doze ntfy-push path starts it via the posted
    // notification) this only hands the ring to `callId`, the call JS shows —
    // and no other call's cancel stops it.
    AsyncFunction("startIncomingCallRing") { callId: String ->
      CallNotifications.ringFor(context, callId)
    }

    // The seated call holds (true) or releases (false) the over-keyguard grant
    // (KeyguardCallGrant's call grant): set on the incoming entry, released on
    // the call's end, so app content is NEVER lock-screen-visible outside a call.
    // The state is native; MainActivity is shown or demoted from it now and at
    // its every creation, new intent and resume. `false` releases the current
    // call's grant only: a launch JS has not seated ends by its own facts
    // (CallLaunch). API 27+ (older devices just require unlock first).
    AsyncFunction("setShowWhenLocked") { enabled: Boolean ->
      KeyguardCallGrant.setCallHeld(enabled)
    }

    // Battery-optimization (Doze) exemption — load-bearing for incoming
    // calls: Doze ignores partial wake locks and defers FGS network, so an
    // idle device's ntfy stream goes quiet for minutes between maintenance
    // windows (the upstream ntfy app documents the same requirement). The
    // hook prompts once after the subscriber starts; sideload/GrapheneOS has
    // no store policy against the dialog.
    AsyncFunction("isIgnoringBatteryOptimizations") {
      val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
      pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    AsyncFunction("requestIgnoreBatteryOptimizations") {
      // The exemption is the ntfy stream's need. The Play build holds no stream
      // (FCM's high-priority messages pass Doze), does not declare the permission
      // (plugins/withPushChannel.js) and never shows this permission
      // (src/infrastructure/permissions/backends.ts): asking there is a bug, named.
      if (!BuildChannel.holdsNtfySubscription(context)) {
        throw IllegalStateException(
          "AnchatNtfy.requestIgnoreBatteryOptimizations: this build's channel is \"${BuildChannel.of(context)}\"; only the direct build asks for the battery exemption",
        )
      }
      val intent = Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:" + context.packageName),
      ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
      context.startActivity(intent)
      Unit
    }

    // Full-screen-intent grant (API 34+) — load-bearing for incoming calls on a
    // LOCKED screen: without it the CallStyle FSI notification (CallNotifications
    // setFullScreenIntent) downgrades to a heads-up that does NOT wake/show on
    // the keyguard. Apps default to NOT granted on API 34+ (notably GrapheneOS),
    // so we route the user to the per-app settings toggle. Pre-34 the permission
    // is implicit (always usable).
    AsyncFunction("canUseFullScreenIntent") {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        true
      } else {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.canUseFullScreenIntent()
      }
    }

    AsyncFunction("requestUseFullScreenIntent") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val intent = Intent(
          Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
          Uri.parse("package:" + context.packageName),
        ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
        context.startActivity(intent)
      }
      Unit
    }

    // Picture-in-Picture for an active call. Arms/disarms the system AUTO-ENTER
    // path (API 31+, always present at our minSdk 34): with autoEnter on, Android
    // shrinks the call Activity into a floating PiP window the instant the user
    // leaves (home / gesture) — no fragile onUserLeaveHint override or
    // AppState-timing race. Called from CallManager: true when a call connects,
    // false on end. The remote RTCView keeps rendering in the shrunk Activity
    // (the WebRTC surface is part of the Activity content); call audio already
    // survives background via the call-media FGS. Manifest carries
    // android:supportsPictureInPicture (set by the withAndroidLaunchMode config
    // plugin, which owns all MainActivity manifest attributes).
    // No-op if the device lacks the PiP feature. iOS uses the RTCView iosPIP prop.
    AsyncFunction("setPipEnabled") { enabled: Boolean, aspectW: Int, aspectH: Int ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return@AsyncFunction Unit
      if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
        return@AsyncFunction Unit
      }
      val activity = appContext.currentActivity ?: return@AsyncFunction Unit
      // Aspect from the caller (video → portrait person, audio → square avatar),
      // clamped to Android's allowed PiP range [1:2.39, 2.39:1] to avoid an
      // IllegalArgumentException. 0/garbage → safe 3:4 default.
      val w = if (aspectW in 1..2390) aspectW else 3
      val h = if (aspectH in 1..2390) aspectH else 4
      val ratio = w.toDouble() / h.toDouble()
      val safe = if (ratio in 0.42..2.39) Rational(w, h) else Rational(3, 4)
      activity.runOnUiThread {
        try {
          val params = PictureInPictureParams.Builder()
            .setAspectRatio(safe)
            .setAutoEnterEnabled(enabled)
            // Let the system seamlessly resize the PiP window. Our video is a
            // SurfaceView (a separate hardware surface); without this the surface
            // doesn't track the PiP window resize → the user "can't resize the
            // PiP". This is the documented flag for resizable video content.
            .setSeamlessResizeEnabled(true)
            .build()
          activity.setPictureInPictureParams(params)
          // Track PiP mode changes so JS can render a remote-only PiP layout.
          if (enabled) registerPipListener(activity) else unregisterPipListener()
        } catch (e: Exception) {
          Log.w(TAG, "setPipEnabled($enabled) failed: ${e.javaClass.simpleName}")
        }
      }
      Unit
    }

    // Arm the NATIVE PiP overlay (avatar + native duration timer) for an active
    // call. Built native because React does NOT re-render/composite while the
    // Activity is PAUSED in PiP (the JS timer froze + the RN content showed
    // white). The overlay is shown/hidden by the PiP-mode listener; the timer is
    // a main-looper Handler that keeps ticking while paused. When the remote peer
    // has a live video track, a native SurfaceViewRenderer (own render thread →
    // composites in PiP) shows the video; otherwise the avatar. streamUrl is the
    // remote MediaStream's react tag (toURL()) used to resolve the VideoTrack.
    AsyncFunction("armPipOverlay") { name: String, startedAtMs: Double, streamUrl: String? ->
      val activity = appContext.currentActivity ?: return@AsyncFunction Unit
      // expo-modules-core types reactContext as Context?; at runtime it's a
      // ReactApplicationContext (a ReactContext) — cast to resolve the WebRTC
      // native module for video-track lookup.
      val ctx = appContext.reactContext as? ReactContext
      Handler(Looper.getMainLooper()).post {
        PipOverlay.arm(activity, name, startedAtMs.toLong(), streamUrl, ctx)
      }
      Unit
    }

    // Update the remote-stream react tag mid-call (audio→video upgrade etc.).
    AsyncFunction("setPipStreamUrl") { streamUrl: String? ->
      Handler(Looper.getMainLooper()).post { PipOverlay.setStreamUrl(streamUrl) }
      Unit
    }

    // A live call's steady tick (CallTicker): delivered to JS as "onCallTick"
    // while the Activity is paused, when JS timers are not.
    AsyncFunction("startCallTicker") { intervalMs: Double ->
      CallTicker.start(intervalMs.toLong()) {
        this@AnchatNtfyModule.sendEvent("onCallTick", mapOf("at" to System.currentTimeMillis().toDouble()))
      }
      Unit
    }

    AsyncFunction("stopCallTicker") {
      CallTicker.stop()
      Unit
    }

    // The person the PiP window shows while it has no video: their name and
    // their picture, a decrypted local file the app holds (never a CID or a
    // key), or null for the initials.
    AsyncFunction("setPipPlaceholder") { name: String, picturePath: String? ->
      Handler(Looper.getMainLooper()).post { PipOverlay.setPlaceholder(name, picturePath) }
      Unit
    }

    AsyncFunction("disarmPipOverlay") {
      Handler(Looper.getMainLooper()).post { PipOverlay.disarm() }
      Unit
    }

    // Expand out of an active PiP window (call ended while in PiP). Android has
    // no "dismiss PiP" API; bringing the activity to the foreground is the
    // documented way to leave PiP — the call-ended UI then dismisses itself.
    // No-op if not currently in PiP. Reuses AppLaunch (NEW_TASK|CLEAR_TOP|
    // SINGLE_TOP) so it never spawns a duplicate MainActivity.
    AsyncFunction("exitPip") {
      // currentActivity is null while IN PiP (the activity is paused, not
      // resumed) — which is exactly when exitPip is called (call ended while the
      // floating window is up). Fall back to the activity the PiP-mode listener
      // is bound to, which IS the in-PiP activity.
      val activity = appContext.currentActivity ?: pipListenerActivity ?: return@AsyncFunction Unit
      activity.runOnUiThread {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInPictureInPictureMode) {
            AppLaunch.mainActivityIntent(activity)?.let { activity.startActivity(it) }
          }
        } catch (e: Exception) {
          Log.w(TAG, "exitPip failed: ${e.javaClass.simpleName}")
        }
      }
      Unit
    }
  }

  companion object {
    private const val TAG = "AnchatNtfyModule"
  }

  // PiP-mode listener (registered on the ComponentActivity, NOT via a MainActivity
  // override) so JS can render a remote-only PiP layout. Kept so we can remove it
  // on disable to avoid leaking across activity instances.
  private var pipListener: Consumer<PictureInPictureModeChangedInfo>? = null
  private var pipListenerActivity: ComponentActivity? = null

  private fun registerPipListener(activity: Activity) {
    val comp = activity as? ComponentActivity ?: return
    if (pipListener != null && pipListenerActivity === comp) return // already on this activity
    unregisterPipListener()
    val l = Consumer<PictureInPictureModeChangedInfo> { info ->
      // Distinguish DISMISS (user closed the PiP window → X/swipe) from EXPAND
      // (user tapped it back to fullscreen). Both fire isInPip=false. On dismiss
      // the activity is heading to STOPPED (lifecycle below STARTED); on expand
      // it RESUMEs (at/above STARTED). JS ends the call on dismiss.
      val dismissed =
        !info.isInPictureInPictureMode &&
          !comp.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
      // Show/hide the native PiP overlay (avatar + native timer) directly — this
      // listener fires on the UI thread. The overlay renders independently of the
      // RN render thread, so the duration keeps ticking + no white in the window.
      if (info.isInPictureInPictureMode) PipOverlay.show() else PipOverlay.hide()
      this@AnchatNtfyModule.sendEvent(
        "onPipModeChanged",
        mapOf("isInPip" to info.isInPictureInPictureMode, "dismissed" to dismissed),
      )
    }
    comp.addOnPictureInPictureModeChangedListener(l)
    pipListener = l
    pipListenerActivity = comp
  }

  private fun unregisterPipListener() {
    val l = pipListener ?: return
    try {
      pipListenerActivity?.removeOnPictureInPictureModeChangedListener(l)
    } catch (_: Exception) {
      // best-effort — the activity may already be gone
    }
    pipListener = null
    pipListenerActivity = null
  }
}
