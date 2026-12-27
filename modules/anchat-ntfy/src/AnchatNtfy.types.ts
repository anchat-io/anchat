/**
 * anchat-ntfy — shared types for the Android ntfy push subscriber.
 *
 * Android (incl. GrapheneOS) has no FCM/Google delivery in this app by design
 * (privacy pillar). The gateway publishes pushes to a self-hosted ntfy server
 * at `${baseUrl}/${topic}`. The device must hold a long-lived subscription to
 * that topic to actually receive + display the push — that is what the native
 * foreground service behind this module does.
 *
 * iOS uses APNs and never touches this module (the JS facade no-ops there).
 */

export interface NtfyStartConfig {
  /**
   * ntfy server base URL, scheme + host, NO trailing slash and NO topic.
   * e.g. "https://push.example.com". The service connects to
   * `${baseUrl}/${topic}/json` (newline-delimited JSON stream).
   */
  baseUrl: string;
  /**
   * The SINGLE-SEGMENT ntfy topic this device listens on — exactly the provider
   * `token` the phone's push topics are registered with (provider "ntfy",
   * `PushTopicKeeper`). RANDOM per device/user (`anchat_<32 hex>` — see
   * src/channels/direct/push.ts getOrCreateNtfyTopic for the privacy rationale:
   * topic secrecy is what keeps the push stream unreadable and unforgeable).
   * MUST match `[-_A-Za-z0-9]{1,64}`: ntfy 404s on multi-segment (slashed)
   * topics, so no slashes.
   */
  topic: string;
  /** Fallback notification title when an ntfy message carries no title. */
  appName: string;
  /**
   * The account the topic belongs to, recorded with it as the device's active
   * account (the composer opens only that account's directory). `stop()` clears
   * both, so a restart must name it again.
   */
  userId: string;
}

/**
 * A call push delivered by the native side. `event` is "call.invite",
 * "call.ended", "accept", "open" or "decline" (the latter three are user
 * notification actions); `payload` is the raw JSON the server put in the ntfy
 * body: a content-free wake with ids
 * only (callId, conversationId, callerUserId, hasVideo, conversationType,
 * timestamp...) and no caller name or call type. Who is calling is read from the
 * contact the device holds for `callerUserId`.
 */
export interface NtfyCallPushEvent {
  event: string;
  payload: string;
}

/** Persisted notification action consumed once at boot. */
/**
 * The call this launch of the app is for, while what becomes of it is not known yet
 * (`CallLaunch.kt`): the App Lock does not prompt while it holds. `untilMs` is the end of the
 * ring's own window (epoch ms), past which it no longer holds.
 */
export interface NtfyCallLaunch {
  callId: string;
  untilMs: number;
}

export interface NtfyPendingCallAction {
  action: string;
  payload: string;
  ts: number;
}

/**
 * A Decline pressed on the incoming-call notification that is still owed to its caller
 * (`CallDeclineLedger.kt`): the ring's payload as the notification carried it, when it was
 * declined (ms), and whether its headless task was started.
 */
export interface NtfyCallDecline {
  callId: string;
  payload: string;
  at: number;
  ran: boolean;
}

/**
 * A message-notification TAP delivered live by the native side (warm path).
 * `payload` is a JSON string `{conversationId, messageId, roomConversationId, type, accountId}` —
 * the JS deep-link handler routes on `type` (group_invitation / message_request →
 * /message-requests) exactly like the iOS APNs path, else navigates to
 * /chat/<conversationId> (opening the room `roomConversationId` when the message
 * was posted in a group sub-channel). The cold-start equivalent is
 * consumePendingMessageTap().
 */
export interface NtfyMessageTapEvent {
  event: string;
  payload: string;
}

/**
 * The server's wake for a low one-time prekey pool, handed to a RUNNING app. `payload` is a JSON string `{user_id, device_id}`: the account and the
 * device whose pool ran low. The wake reaches every device of the account on this
 * platform, so the listener looks only when both are its own. With no running app
 * the same wake starts the headless task `AnchatPrekeysLow` instead.
 */
export interface NtfyPrekeysLowEvent {
  payload: string;
}

/** The server's deposit wake: `payload` is `{"user_id": "..."}`. */
export interface NtfyDepositWakeEvent {
  payload: string;
}

/** Persisted message-tap deep-link consumed once at cold-start boot. */
export interface NtfyPendingMessageTap {
  conversationId: string;
  messageId: string;
  /**
   * For a room (CHANNEL) message: the room's channel id to auto-select inside the
   * parent group `conversationId`. Empty string for DIRECT/GROUP messages.
   */
  roomConversationId: string;
  /**
   * The server's notification routing type ("group_invitation" / "message_request"
   * / "" for a normal message) — mirrors the iOS APNs data.type. The JS handler
   * routes invitations to /message-requests on it; empty → chat deep-link.
   */
  type: string;
  /**
   * The account the notification was posted for: the one its wake's tag mapped to on this
   * phone, or the account an opened row was for. Empty from a build before it. The
   * tap is refused when another account is signed in.
   */
  accountId: string;
  ts: number;
}

/**
 * The steps of a wake's way to its notification the JavaScript marks (the native
 * `WakeTimeline`, which marks the others: the wake received, the process start, the task service
 * started, the notification posted). In the order a cold start passes them.
 */
export const NTFY_WAKE_JS_MARKS = [
  "js_task_entered",
  "account_restored",
  "db_open",
  "stack_built",
  // The session bound from the pair an earlier process kept (no proof, no round trip).
  "binding_reused",
  "session_bound",
  "socket_connected",
  "mailbox_serving",
  // A wake's own way to its pull is ready (relations built, the kept mailbox).
  "wake_pull_ready",
  // What the page owes, judged in the transaction that moves the cursor over it.
  "owed_judged",
  // The page owed the person nothing (the message, if any, comes later).
  "page_owed_nothing",
  "first_page_committed",
  // The page's judgement waited behind an interval already being told;
  // or it was thrown away (the mark moved) and its interval read afresh.
  "judged_page_waited",
  "judgement_discarded",
  // The person's notifications are judged and their posts begin (never the sender's receipt).
  "posting",
] as const;

export type NtfyWakeMark = (typeof NTFY_WAKE_JS_MARKS)[number];

/** How a call is told to the system's call stack: answered, placed, or a Space started or joined. */
export type NtfySystemCallKind = "answering" | "dialing" | "joining";

/**
 * What the system said about a call told to it. "owned": it has the call (answered, dialing or
 * joined). "blocked": another call was live and the system did not take ours. "failed": no other
 * call was live and the system did not take ours. `why` and `ms` are for the log only.
 */
export interface NtfySystemCallWord {
  outcome: "owned" | "blocked" | "failed";
  why: string;
  ms: number;
}

/**
 * What the system did to a call it holds, named by the token its begin carried: ended it (a
 * phone call answered or resumed over it, a headset's hang-up), settled its route, muted or
 * unmuted it (a car, a watch), or left a phone call on hold after it.
 */
export type NtfySystemCallEvent =
  | { type: "ended"; token: number }
  | { type: "route"; token: number; route: "speaker" | "earpiece" | "external" }
  | { type: "mute"; token: number; muted: boolean }
  | { type: "held"; token: number };

export interface IAnchatNtfy {
  /**
   * One step of a wake's way to its notification is done (`WakeTimeline`): kept when a
   * wake's timeline is open and the step not yet marked, else nothing. Synchronous. Never throws.
   */
  wakeMark(name: NtfyWakeMark): void;
  /**
   * Post the notification of a message opened from the mailbox, composed
   * like a `message.new` wake: names from the directory, never the text. `kind`
   * is "message", "mention" (a message that mentions the account: composed like
   * "message" and exempt from the native mute check, because the caller already
   * judged the mute against the opened row), "request" (a DM request,
   * an empty `messageId`), "invitation" (a private group's invitation, an empty
   * `messageId`) or "pin" (composed as `message.pinned`). A room's message names its
   * GROUP as `conversationId` and the room as `roomConversationId` (else ""), as a
   * server wake does: the title reads "Group · Room" and the tap opens the room.
   * `senderUserId` is who wrote the opened message (or made the pin), who asked (a request) or
   * who invited (an invitation), "" when none: a GROUP's text then names the writer ("Maria: New
   * message"). `personName` / `groupName`: a request's or invitation's names the device knows, ""
   * when none; for a message or a pin the writer's (a DM's title) and the group's (always given
   * for a group's, never for a DM's), with `roomName` for a room's: preferred over the directory,
   * which is rewritten after the pull. `update`: post again in place only if still shown, quietly.
   */
  /** One record: Expo's AsyncFunction takes at most eight positional arguments. */
  postOpenedMessage(message: {
    recipientUserId: string;
    conversationId: string;
    messageId: string;
    kind: "message" | "mention" | "request" | "invitation" | "pin";
    roomConversationId: string;
    senderUserId: string;
    personName: string;
    groupName: string;
    roomName: string;
    update: boolean;
  }): Promise<void>;
  /**
   * An account wake whose item the app read at its position on the account's own
   * feed (`wakePosition.ts`), handed back as the wake JSON it came as with the ids merged in
   * (`conversationId`, `roomConversationId`, `messageId`, `spaceId`), or as it came when the item
   * could not be read (the generic wording). Composed natively as a server wake (the directory's
   * names, the mute; a `badge.sync` takes that chat's notifications down) for `recipientUserId`,
   * the account the JS read it for. A body that is not a wake envelope is thrown.
   */
  postResolvedWake(recipientUserId: string, wakeJson: string): Promise<void>;
  /**
   * The security alert at position `p` is the own QR link's join: not posted, and owed
   * no longer (`SecurityAlertOwed`).
   */
  dropOwnLinkAlert(recipientUserId: string, p: number): Promise<void>;
  postFeedWakes(
    recipientUserId: string,
    wakesJson: string,
    max: number,
  ): Promise<{ posted: number; summarized: number; held: number }>;
  /**
   * Start (or re-point) the foreground subscription service. Each call
   * re-points unconditionally: it cancels any in-flight stream and reopens
   * against the given topic — so the CALLER must dedupe (useOramaPushRegistration
   * starts it once per signed-in account). Calling repeatedly with
   * the same topic would needlessly reconnect.
   * The config is persisted so a BOOT_COMPLETED receiver can resume after reboot.
   */
  start(config: NtfyStartConfig): Promise<void>;
  /** Stop the subscription and clear the persisted config (call on logout). */
  stop(): Promise<void>;
  /** Whether the foreground subscription service is currently running. */
  isRunning(): Promise<boolean>;
  /**
   * Record the active account's internal userId so the foreground service can
   * drop a background message addressed to a DIFFERENT account on this device
   * (multi-account cross-account guard). Pass null/"" to clear (logout).
   */
  setActiveUser(userId: string | null): Promise<void>;
  /**
   * Record the conversation the user is currently viewing (ChatScreen), or null
   * when no chat is open. While the app is in the foreground, the service
   * SUPPRESSES a message notification whose conversationId matches — the Android
   * counterpart of the iOS in-app foreground suppression. In-memory
   * only: it is meaningless once the process dies, so it is never persisted.
   */
  setActiveConversation(conversationId: string | null): Promise<void>;
  /**
   * Dismiss all delivered message notifications (the ongoing foreground-service
   * notification is preserved). Call when the app comes to foreground so the
   * launcher unread badge clears once the user has seen the app.
   */
  clearMessageNotifications(): Promise<void>;
  /**
   * Dismiss ONE chat's message notifications (a group's rooms included when the
   * group is named): the account read it on another device. Logged natively with
   * the count. Every other chat's notifications stay.
   */
  dismissConversationNotifications(conversationId: string): Promise<void>;
  /**
   * Dismiss the message notifications whose type is one of `types` (one posted before the type
   * was kept on it is not touched). Logged natively with the types and the count. Every other
   * notification stays.
   */
  dismissTypeNotifications(types: string[]): Promise<void>;
  /** Read-and-clear the persisted incoming-call notification action. */
  consumePendingCallAction(): Promise<NtfyPendingCallAction | null>;
  /** Every notification Decline still owed to its caller, oldest first. */
  callDeclines(): Promise<NtfyCallDecline[]>;
  /** The decline of `callId` went (or the call was settled otherwise): forgotten. */
  settleCallDecline(callId: string): Promise<void>;
  /**
   * An account leaves this phone: its declines go (and any that names no account). With
   * `accountId` null, the launch sweep: the declines of every account not in `keepAccountIds`
   * go, and those that name no account stay. Nothing left: record and key go.
   */
  eraseCallDeclines(accountId: string | null, keepAccountIds: string[] | null): Promise<void>;
  /**
   * An account leaves this phone: what its rings, taps and pushes left in the phone's sealed
   * records goes (`PhoneRecords.erase`). With `accountId` null, the launch sweep: only what names an
   * account not in `keepAccountIds` goes; what names no account stays.
   */
  erasePhoneRecords(accountId: string | null, keepAccountIds: string[] | null): Promise<void>;
  /** The account's told feed position (a sealed record of the phone), null when none was recorded. */
  feedToldThrough(accountId: string): Promise<number | null>;
  /** Moves the account's told feed position forward to `seq`, never back. */
  advanceFeedToldThrough(accountId: string, seq: number): Promise<void>;
  /** The unsettled call launch (synchronous), or null. */
  pendingCallLaunch(): NtfyCallLaunch | null;
  /**
   * JS's replay settled the launch of `callId`: `seated` passes its keyguard grant to the seated
   * call, otherwise the grant ends. Another call's launch is untouched.
   */
  settleCallLaunch(callId: string, seated: boolean): Promise<void>;
  /** Whether the device's keyguard is locked now, asked of the system (synchronous). */
  isKeyguardLocked(): boolean;
  /** Read-and-clear the conversation a message-notification tap stashed at boot. */
  consumePendingMessageTap(): Promise<NtfyPendingMessageTap | null>;
  /** Dismiss the incoming-call notification for callId + suppress re-rings. */
  cancelCallNotification(callId: string): Promise<void>;
  /**
   * Post the incoming-call full-screen-intent for a call that arrived over WS
   * while the app was alive in the background (no ntfy push fires then).
   * `payloadJson` is the call.invite envelope ({type,callId,callerName,hasVideo}).
   */
  presentIncomingCall(payloadJson: string): Promise<void>;
  /**
   * Stop the active incoming-call ring (CallRingtonePlayer), whichever call
   * owns it, + dismiss its notification. The native ring is started when the FSI
   * notification is posted (backgrounded/locked) or by startIncomingCallRing; the
   * in-app overlay accept/decline path does NOT go through any cancel()
   * chokepoint, so JS calls this to stop the ring there.
   */
  stopIncomingCallRing(): Promise<void>;
  /**
   * Start the native incoming-call ring (CallRingtonePlayer) directly, with no
   * notification — the SINGLE ring source for JS-alive incoming calls. `callId`
   * becomes the ring's owner, and no other call's cancel stops it. Never
   * double-rings: if the ntfy-push path already started the player, this only
   * hands the ring to `callId`.
   */
  startIncomingCallRing(callId: string): Promise<void>;
  /**
   * Start the camera/microphone foreground service so a call keeps capturing
   * while backgrounded (Android 14+ blocks bg capture otherwise). `video` adds
   * the camera FGS type. Idempotent — re-call to change the type.
   */
  startCallMediaService(video: boolean): Promise<void>;
  /** Stop the call-media foreground service (on call end). */
  stopCallMediaService(): Promise<void>;
  // The call told to the system's call stack (CallTelecom.kt). Optional: a binary built
  // before them lacks them. `token` is a counter the app mints per call; it names nothing.
  /** The device has the system's call stack. */
  systemCallSupported?(): boolean;
  /** Another call holds the audio and none of the app's is live (the audio mode; no permission). */
  systemCallOtherCallLive?(): boolean;
  /** The app's own audio starts (true) or ends (false) a call of ours; set before the audio starts. */
  systemCallAppAudio?(on: boolean): void;
  /** Tell the system about a call; resolves once with its word. */
  systemCallBegin?(
    token: number,
    kind: NtfySystemCallKind,
    video: boolean,
    speaker: boolean,
    otherCallLive: boolean,
  ): Promise<NtfySystemCallWord>;
  /** A placed call was answered: make it active. Resolves whether it became active. */
  systemCallActive?(token: number): Promise<boolean>;
  /** The loudspeaker (true) or the best private endpoint (false). */
  systemCallSpeaker?(token: number, on: boolean): Promise<void>;
  /** The placed call's ringback, wanted or not. */
  systemCallRingback?(token: number, on: boolean): Promise<void>;
  /** Clear a mute the system set on the call (a car, a watch). */
  systemCallUnmute?(token: number): Promise<void>;
  /** End the call; the tone plays before the disconnect. */
  systemCallEnd?(
    token: number,
    cause: "local" | "remote",
    tone: "none" | "busy" | "ended",
  ): Promise<void>;
  /** End whatever call is told to the system. */
  systemCallEndAny?(why: string): Promise<void>;
  /**
   * Arm/disarm system PiP auto-enter for an active call (API 31+; always present
   * at minSdk 34). When armed, leaving the app shrinks the call Activity into a
   * floating PiP window. true on connect, false on end. aspectW/aspectH set the
   * PiP window shape (clamped native-side to Android's allowed range).
   */
  setPipEnabled(enabled: boolean, aspectW: number, aspectH: number): Promise<void>;
  /** Expand out of an active PiP window (call ended while in PiP). No-op if not in PiP. */
  exitPip(): Promise<void>;
  /**
   * Arm the native PiP overlay (avatar + native duration timer) for an active
   * call. `startedAtMs` = call-connect wall-clock ms. Rendered natively so it
   * updates while the Activity is paused in PiP (React doesn't).
   */
  armPipOverlay(name: string, startedAtMs: number, streamUrl?: string): Promise<void>;
  /** Update the remote-stream react tag on the live PiP overlay (audio→video). */
  setPipStreamUrl(streamUrl?: string): Promise<void>;
  /** Remove the native PiP overlay (call end). */
  disarmPipOverlay(): Promise<void>;
  /**
   * The person the PiP window shows while it has no video: `name` (the
   * initials) and `picturePath`, a decrypted local file, or null for the
   * initials.
   */
  setPipPlaceholder(name: string, picturePath: string | null): Promise<void>;
  /**
   * Start the call's steady tick ("onCallTick" every `intervalMs`), which keeps
   * running while the Activity is paused (PiP, background), when JS timers do
   * not. Replaces a running one.
   */
  startCallTicker(intervalMs: number): Promise<void>;
  /** Stop the call's tick. Idempotent. */
  stopCallTicker(): Promise<void>;
  /**
   * The seated call holds (true) or releases (false) the over-keyguard grant (API 27+). Native
   * state, projected onto MainActivity at its creation, new intent and resume.
   */
  setShowWhenLocked(enabled: boolean): Promise<void>;
  /** Whether the app is exempt from battery optimization (Doze). */
  isIgnoringBatteryOptimizations(): Promise<boolean>;
  /** Fire the system dialog requesting the Doze exemption. */
  requestIgnoreBatteryOptimizations(): Promise<void>;
  /** Whether the app may post full-screen-intent notifications (API 34+). */
  canUseFullScreenIntent(): Promise<boolean>;
  /** Route the user to the per-app full-screen-intent settings toggle (API 34+). */
  requestUseFullScreenIntent(): Promise<void>;
}
