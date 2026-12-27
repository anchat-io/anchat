/**
 * anchat-ntfy — JS facade for the native Android ntfy push subscriber.
 *
 * The Expo native module is registered under the name "AnchatNtfy" and is
 * Android-ONLY (a foreground service holding a persistent ntfy connection).
 * On iOS (APNs handles delivery) or on an Android dev-client
 * built before this module was added, `requireNativeModule` throws; we swallow
 * that and report `isNtfyAvailable() === false`. After `pnpm android:devnet`
 * rebuilds the dev client, the module resolves and `startNtfySubscription`
 * launches the real foreground service.
 *
 * Why a native foreground service (not a JS subscriber): a JS-only stream dies
 * the moment the app backgrounds or is killed, so it would NOT deliver push
 * "everywhere". The foreground service keeps one long-lived connection alive
 * across background/killed/boot, which is the works-everywhere, GrapheneOS-
 * correct design.
 */

import { Platform } from "react-native";
import type {
  IAnchatNtfy,
  NtfyCallDecline,
  NtfyCallLaunch,
  NtfyCallPushEvent,
  NtfyDepositWakeEvent,
  NtfyMessageTapEvent,
  NtfyPendingCallAction,
  NtfyPendingMessageTap,
  NtfyPrekeysLowEvent,
  NtfyStartConfig,
  NtfySystemCallEvent,
  NtfySystemCallKind,
  NtfySystemCallWord,
  NtfyWakeMark,
} from "./AnchatNtfy.types";

export type {
  NtfyWakeMark,
  NtfyCallDecline,
  NtfyCallLaunch,
  NtfyCallPushEvent,
  NtfyMessageTapEvent,
  NtfyPendingCallAction,
  NtfyPendingMessageTap,
  NtfyPrekeysLowEvent,
  NtfyStartConfig,
  NtfySystemCallEvent,
  NtfySystemCallKind,
  NtfySystemCallWord,
} from "./AnchatNtfy.types";

// The native module doubles as an event emitter for "onCallPush" + "onMessageTap"
// (Expo modules expose addListener on the module object itself).
type NativeModuleWithEvents = IAnchatNtfy & {
  addListener(event: "onCallPush", listener: (e: NtfyCallPushEvent) => void): { remove(): void };
  addListener(
    event: "onMessageTap",
    listener: (e: NtfyMessageTapEvent) => void,
  ): { remove(): void };
  addListener(
    event: "onPrekeysLow",
    listener: (e: NtfyPrekeysLowEvent) => void,
  ): { remove(): void };
  addListener(
    event: "onDepositWake",
    listener: (e: NtfyDepositWakeEvent) => void,
  ): { remove(): void };
  addListener(
    event: "onPipModeChanged",
    listener: (e: { isInPip: boolean; dismissed: boolean }) => void,
  ): { remove(): void };
  addListener(
    event: "onAppVisibility",
    listener: (e: { visible: boolean }) => void,
  ): { remove(): void };
  addListener(event: "onCallTick", listener: (e: { at: number }) => void): { remove(): void };
  addListener(event: "onCallLaunchChanged", listener: () => void): { remove(): void };
  addListener(event: "onCallTaskRemoved", listener: () => void): { remove(): void };
  addListener(event: "onOpenedLink", listener: () => void): { remove(): void };
  addListener(
    event: "onSystemCall",
    listener: (e: NtfySystemCallEvent) => void,
  ): { remove(): void };
  takePendingOpenedLink?(): string | null;
  addListener(
    event: "onKeyguardChanged",
    listener: (e: { locked: boolean }) => void,
  ): { remove(): void };
  isAppVisible(): boolean;
};

let nativeModule: NativeModuleWithEvents | null = null;

if (Platform.OS === "android") {
  try {
    // Lazy require so a missing native module (pre-rebuild) degrades to
    // "unavailable" instead of throwing during JS evaluation.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { requireNativeModule } = require("expo");
    nativeModule = requireNativeModule("AnchatNtfy") as NativeModuleWithEvents;
  } catch {
    nativeModule = null;
  }
}

/** True only when the native Android ntfy foreground-service module is present. */
export function isNtfyAvailable(): boolean {
  return nativeModule != null;
}

/**
 * One mark of the native wake timeline (`WakeTimeline.kt`): the step `name` of a wake's
 * way to its notification is done. A measurement, never a fact anything decides on: a no-op where
 * the module is absent (iOS, whose wakes are the notification extension's), and nothing waits on
 * it. The app calls it through `wakeMark` (src/infrastructure/notify/wakeMark.ts), which says a
 * failure and goes on.
 */
export function markNtfyWake(name: NtfyWakeMark): void {
  if (!nativeModule) return;
  nativeModule.wakeMark(name);
}

/**
 * Start / re-point the persistent ntfy subscription foreground service. No-op on
 * iOS and on Android builds without the native module. Rejects only on a real
 * native error so callers can log it (no silent fallback).
 */
export async function startNtfySubscription(config: NtfyStartConfig): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.start(config);
}

/** Stop the subscription and clear persisted config (call on logout). No-op when unavailable. */
export async function stopNtfySubscription(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.stop();
}

/** Whether the foreground subscription service is running. False when unavailable. */
export async function isNtfySubscriptionRunning(): Promise<boolean> {
  if (!nativeModule) return false;
  return nativeModule.isRunning();
}

/**
 * Record the active account's internal userId (call on login / account switch;
 * pass null on logout). Lets the Android foreground service drop a background
 * message addressed to a different account on this device. No-op on iOS / when
 * the native module is absent.
 */
export async function setNtfyActiveUser(userId: string | null): Promise<void> {
  // `setActiveUser` is a newer native method. A dev client / installed build that
  // predates it (JS hot-reloads instantly, but the native module only updates on
  // a rebuild) won't expose it — calling it then throws "is not a function". Guard
  // on the method's presence so this degrades to a no-op until the native side is
  // rebuilt, at which point the marker starts being written. Not a bug-masking
  // fallback: the Android cross-account filter is simply inert until that rebuild.
  if (typeof nativeModule?.setActiveUser !== "function") return;
  await nativeModule.setActiveUser(userId);
}

/**
 * Record the conversation the user is currently viewing (ChatScreen), or null on
 * close. While the app is foreground, the Android ntfy service SUPPRESSES a
 * message notification whose conversationId matches — the counterpart
 * of the iOS in-app foreground suppression, which only covers expo/APNs-delivered
 * notifications (Android posts message notifications natively, bypassing it).
 *
 * Method-presence guarded like {@link setNtfyActiveUser}: a dev client / installed
 * build predating this native method degrades to a no-op (the suppression is inert
 * until the native side is rebuilt), never a thrown "is not a function". No-op on
 * iOS / when the native module is absent.
 */
export async function setNtfyActiveConversation(conversationId: string | null): Promise<void> {
  if (typeof nativeModule?.setActiveConversation !== "function") return;
  await nativeModule.setActiveConversation(conversationId);
}

/**
 * Dismiss delivered ntfy message notifications (keeps the foreground-service
 * notification). Call on app foreground so the unread launcher badge clears.
 * No-op on iOS / when the native module is absent.
 */
export async function clearNtfyMessageNotifications(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.clearMessageNotifications();
}

/**
 * Dismiss the posted message notifications of ONE chat (a group's rooms included
 * when the group is named), and no other: the account read it on another device
 * and this device applied the read (`ownReadLanded.ts`). Android only; the
 * module's absence is said by throwing, never a quiet nothing.
 */
export async function dismissNtfyConversationNotifications(conversationId: string): Promise<void> {
  if (!nativeModule)
    throw new Error(
      "dismissNtfyConversationNotifications: the AnchatNtfy module is not in this build",
    );
  await nativeModule.dismissConversationNotifications(conversationId);
}

/**
 * Dismiss the posted message notifications whose type is one of `types` (requests, invitations
 * and join requests once the Requests inbox is seen: their tap opens that inbox, never a chat).
 * Android only; the module's absence is said by throwing, never a quiet nothing.
 */
export async function dismissNtfyTypeNotifications(types: readonly string[]): Promise<void> {
  if (!nativeModule)
    throw new Error("dismissNtfyTypeNotifications: the AnchatNtfy module is not in this build");
  await nativeModule.dismissTypeNotifications([...types]);
}

/**
 * Subscribe to live call push events (invite/cancel from the foreground
 * service, accept/open/decline from notification actions). Returns a
 * disposer; no-op disposer when the module is absent (iOS / pre-rebuild).
 */
export function addNtfyCallPushListener(listener: (e: NtfyCallPushEvent) => void): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onCallPush", listener);
  return () => sub.remove();
}

/**
 * The link another app opened AnChat with (Android, LinkReceiveActivity), taken once from
 * native memory: null when none waits, on iOS, or where the native function is missing (a
 * build before it).
 */
export function takePendingOpenedLink(): string | null {
  if (!nativeModule?.takePendingOpenedLink) return null;
  try {
    return nativeModule.takePendingOpenedLink() ?? null;
  } catch {
    return null;
  }
}

/** Hear that a link waits to be taken (Android). A no-op disposer where the module is absent. */
export function addOpenedLinkListener(listener: () => void): () => void {
  if (!nativeModule?.takePendingOpenedLink) return () => {};
  const sub = nativeModule.addListener("onOpenedLink", listener);
  return () => sub.remove();
}

/**
 * Hear the app's task swiped away while a call's media service runs (Android). The call is to
 * end as a hang-up. A no-op disposer where the module is absent (iOS has no such event).
 */
export function addNtfyCallTaskRemovedListener(listener: () => void): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onCallTaskRemoved", listener);
  return () => sub.remove();
}

/**
 * Whether the app is in front of the user — counted from its activities'
 * start/stop, PiP counting as away (native AppVisibility) — which React Native's AppState is
 * not on Android: it drops events and reports our own trampoline activity as a
 * leave. `null` when the module is absent (iOS), which has no such source.
 */
export function isNtfyAppVisible(): boolean | null {
  return nativeModule ? nativeModule.isAppVisible() : null;
}

/**
 * Subscribe to process visibility changes (see isNtfyAppVisible). `null` when
 * the module is absent — the caller must use another source, not assume one.
 */
export function addNtfyAppVisibilityListener(
  listener: (visible: boolean) => void,
): (() => void) | null {
  if (!nativeModule) return null;
  const sub = nativeModule.addListener("onAppVisibility", e => listener(e.visible));
  return () => sub.remove();
}

/**
 * The call this launch of the app is for, while what becomes of it is not known yet
 * (`CallLaunch.kt`), or null. Null on iOS (CallKit owns its incoming call; no such launch).
 */
export function getNtfyCallLaunch(): NtfyCallLaunch | null {
  if (!nativeModule) return null;
  return nativeModule.pendingCallLaunch();
}

/** Hear every change of the call launch. A no-op disposer where the module is absent. */
export function addNtfyCallLaunchListener(listener: () => void): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onCallLaunchChanged", listener);
  return () => sub.remove();
}

/**
 * The replay of the persisted call action settled the launch of `callId` (the launch's own id,
 * as `getNtfyCallLaunch` names it): `seated` when a call is seated now; otherwise the native
 * keyguard grant ends with it. A launch of another call is untouched.
 */
export async function settleNtfyCallLaunch(callId: string, seated: boolean): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.settleCallLaunch(callId, seated);
}

/**
 * An Android build without the AnchatNtfy native module: a broken build, said by name. The
 * keyguard fact is security (the App Lock's cover rests on it), so it is never defaulted.
 */
export class NtfyNativeModuleMissingError extends Error {
  constructor(what: string) {
    super(`AnchatNtfy native module missing on Android: cannot read ${what}`);
    this.name = "NtfyNativeModuleMissingError";
  }
}

/**
 * Whether the device's keyguard is locked, asked of the system (`KeyguardState.kt`). False on
 * iOS by platform: the app is never drawn over its lock screen there (CallKit draws the call
 * natively). On Android a missing native module THROWS (`NtfyNativeModuleMissingError`): never
 * "unlocked" by default, which would open the keyguard invariant.
 */
export function getNtfyKeyguardLocked(): boolean {
  if (Platform.OS !== "android") return false;
  if (!nativeModule) throw new NtfyNativeModuleMissingError("the keyguard state");
  return nativeModule.isKeyguardLocked();
}

/**
 * Hear every change of the keyguard's state. iOS: nothing to hear (a no-op disposer). Android
 * without the native module: throws, as the read does.
 */
export function addNtfyKeyguardListener(listener: (locked: boolean) => void): () => void {
  if (Platform.OS !== "android") return () => {};
  if (!nativeModule) throw new NtfyNativeModuleMissingError("the keyguard state");
  const sub = nativeModule.addListener("onKeyguardChanged", e => listener(e.locked));
  return () => sub.remove();
}

/** Read-and-clear the persisted incoming-call notification action (boot path). */
export async function consumePendingNtfyCallAction(): Promise<NtfyPendingCallAction | null> {
  if (!nativeModule) return null;
  return nativeModule.consumePendingCallAction();
}

/**
 * Every Decline pressed on the incoming-call notification that is still owed to its caller
 * (`CallDeclineLedger.kt`), oldest first. Empty where the module is absent (iOS: CallKit's End
 * is its own path).
 */
export async function listNtfyCallDeclines(): Promise<NtfyCallDecline[]> {
  if (!nativeModule) return [];
  return nativeModule.callDeclines();
}

/** The decline of `callId` went, or the call was settled otherwise: the ledger forgets it. */
export async function settleNtfyCallDecline(callId: string): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.settleCallDecline(callId);
}

/**
 * An account leaves this phone: the declines made under it go (`CallDeclineLedger.erase`). With
 * `accountId` null, the launch sweep: the declines of accounts not in `keepAccountIds` go.
 */
export async function eraseNtfyCallDeclines(
  accountId: string | null,
  keepAccountIds: string[] | null,
): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.eraseCallDeclines(accountId, keepAccountIds);
}

/**
 * An account leaves this phone: what its rings, taps and pushes left in the phone's sealed
 * records goes (`PhoneRecords.erase`). With `accountId` null, the launch sweep: only what names an
 * account not in `keepAccountIds` goes.
 */
export async function eraseNtfyPhoneRecords(
  accountId: string | null,
  keepAccountIds: string[] | null,
): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.erasePhoneRecords(accountId, keepAccountIds);
}

/**
 * Android only: the newest position of the account's own feed this phone told a notification of,
 * null when none was recorded (the position task catches the feed up from here). A sealed record
 * of the phone, erased with its account (`eraseNtfyPhoneRecords`). Throws when it cannot be read
 * now, and where the module is absent.
 */
export async function feedToldThrough(accountId: string): Promise<number | null> {
  if (!nativeModule) throw new Error("feedToldThrough: the AnchatNtfy module is not in this build");
  return nativeModule.feedToldThrough(accountId);
}

/** Android only: moves the account's told feed position forward to `seq`, never back. */
export async function advanceFeedToldThrough(accountId: string, seq: number): Promise<void> {
  if (!nativeModule) {
    throw new Error("advanceFeedToldThrough: the AnchatNtfy module is not in this build");
  }
  await nativeModule.advanceFeedToldThrough(accountId, seq);
}

/**
 * Subscribe to live message-notification TAP events (warm path: the app was
 * alive when the user tapped a chat notification). The listener receives a JSON
 * payload `{conversationId, messageId}`; navigate to the chat. Returns a
 * disposer; no-op disposer when the module is absent (iOS / pre-rebuild).
 */
export function addNtfyMessageTapListener(listener: (e: NtfyMessageTapEvent) => void): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onMessageTap", listener);
  return () => sub.remove();
}

/**
 * Subscribe to the server's low-prekey-pool wake while the app is in front. The listener gets `{ userId, deviceId }` — the account and device
 * whose pool ran low — and decides whether that is its own. Returns a disposer;
 * a no-op one when the module is absent (iOS / pre-rebuild).
 *
 * The native side hands the wake here only with the app in front. Behind, a
 * listener is alive but its timers, and so its socket, are stopped: the headless
 * task is started instead, and looks through the running stack.
 */
export function addNtfyPrekeysLowListener(
  listener: (wake: { userId: string; deviceId: string }) => void,
): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onPrekeysLow", e => {
    // The native side builds this string; one that does not parse is a bug on
    // that side and is thrown, not guessed at.
    const wake = JSON.parse(e.payload) as { user_id?: unknown; device_id?: unknown };
    if (typeof wake.user_id !== "string" || typeof wake.device_id !== "string") {
      throw new Error("onPrekeysLow: the payload does not name an account and a device");
    }
    listener({ userId: wake.user_id, deviceId: wake.device_id });
  });
  return () => sub.remove();
}

/**
 * Subscribe to the server's deposit wake while the app is in front: the listener
 * gets the account it is for, and pulls the mailbox if it is its own. The native
 * side hands the wake here only with the app in front; behind it starts the
 * headless task `AnchatMailboxDeposit`, listener or not, because JS timers (and
 * with them the socket) stop there. A no-op disposer when the module is absent.
 */
export function addNtfyDepositWakeListener(
  listener: (wake: { userId: string }) => void,
): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onDepositWake", e => {
    // Built by the native side: a payload that does not parse is its bug, thrown.
    const wake = JSON.parse(e.payload) as { user_id?: unknown };
    if (typeof wake.user_id !== "string" || wake.user_id === "") {
      throw new Error("onDepositWake: the payload does not name an account");
    }
    listener({ userId: wake.user_id });
  });
  return () => sub.remove();
}

/**
 * Post the notification a message opened from the mailbox is owed:
 * composed natively like a `message.new` wake — names from the notification
 * directory, never the text. `kind` says what it is: a new message, a message that
 * mentions the account (`mention`: it skips the native mute check, the caller having
 * judged the mute and the mention against the opened row), a DM request or a group
 * invitation (`messageId` null) or a pinned message (composed as `message.pinned`).
 * A room's message names its group as `conversationId` and the room as
 * `roomConversationId` (null otherwise): the title reads "Group · Room" as on `main`.
 * `senderUserId` is who wrote the opened message (or made the pin), who asked (a request) or
 * who invited (an invitation): in a GROUP the composer words a message "<name>: New message".
 * `names` carries the names the device KNOWS (absent when it knows none: the composer reads its
 * directory, or says the generic text, never a placeholder), read from the database at the post
 * because the directory is rewritten after it: for a request or an invitation the person's and
 * the group's; for a message or a pin the writer's (a DM's other person: the title), and for a
 * group its name and a room's name (the first notification of a chat, a renamed group or a new
 * room the same pull laid in).
 * `update` posts again in place a notification still on screen, quietly (a name that landed).
 * Android only; the module's absence is said by throwing, never a quiet nothing.
 */
export async function postNtfyOpenedMessage(
  recipientUserId: string,
  conversationId: string,
  messageId: string | null,
  kind: "message" | "mention" | "request" | "invitation" | "pin",
  roomConversationId: string | null,
  senderUserId: string | null,
  names: { personName?: string; groupName?: string; roomName?: string; update: boolean },
): Promise<void> {
  if (!nativeModule)
    throw new Error("postNtfyOpenedMessage: the AnchatNtfy module is not in this build");
  await nativeModule.postOpenedMessage({
    recipientUserId,
    conversationId,
    messageId: messageId ?? "",
    kind,
    roomConversationId: roomConversationId ?? "",
    senderUserId: senderUserId ?? "",
    personName: names.personName ?? "",
    groupName: names.groupName ?? "",
    roomName: names.roomName ?? "",
    update: names.update,
  });
}

/**
 * Hand an account wake back to the native composer once its item was read at its position
 * (`PositionWake`): `wake` is the wake as it came, with the ids merged in, or
 * as it came when the item could not be read (the composer then says the generic wording).
 * Android only; the module's absence is said by throwing, never a quiet nothing.
 */
export async function postNtfyResolvedWake(
  recipientUserId: string,
  wake: Record<string, unknown>,
): Promise<void> {
  if (!nativeModule)
    throw new Error("postNtfyResolvedWake: the AnchatNtfy module is not in this build");
  await nativeModule.postResolvedWake(recipientUserId, JSON.stringify(wake));
}

/**
 * The security alert at position `p` is about the device this phone's QR link approves
 * (read at `p`, `isOwnLinkJoinAlert`): nothing is posted, and the native side owes it no longer
 * (`SecurityAlertOwed`). Every other alert goes through `postNtfyResolvedWake`; one the task never
 * settles is posted natively at its deadline. Android only; the module's absence is thrown.
 */
export async function dropNtfyOwnLinkAlert(recipientUserId: string, p: number): Promise<void> {
  if (!nativeModule)
    throw new Error("dropNtfyOwnLinkAlert: the AnchatNtfy module is not in this build");
  await nativeModule.dropOwnLinkAlert(recipientUserId, p);
}

/**
 * Hand the public groups' messages of the account's feed, caught up between the last position
 * this phone told and a `message.new` wake's, to the native
 * composer: oldest first, each a wake with its ids and its own position `p`. Each is judged as a
 * server wake (names, mute, the chat on screen, "Show in notifications"); the newest `max` shown
 * are posted, each keyed by its position, the rest summed up in one notification that names
 * nobody. Answers the counts. Android only; the module's absence is said by throwing.
 */
export async function postNtfyFeedWakes(
  recipientUserId: string,
  wakes: readonly Record<string, unknown>[],
  max: number,
): Promise<{ posted: number; summarized: number; held: number }> {
  if (!nativeModule)
    throw new Error("postNtfyFeedWakes: the AnchatNtfy module is not in this build");
  return nativeModule.postFeedWakes(recipientUserId, JSON.stringify(wakes), max);
}

/**
 * Read-and-clear the conversation a message-notification tap stashed on a
 * cold-start boot (the warm path delivers via addNtfyMessageTapListener). The
 * deep-link handler calls this once at launch and navigates to the chat.
 */
export async function consumePendingNtfyMessageTap(): Promise<NtfyPendingMessageTap | null> {
  if (!nativeModule) return null;
  return nativeModule.consumePendingMessageTap();
}

/** Dismiss the incoming-call notification for callId + suppress re-rings. */
export async function cancelNtfyCallNotification(callId: string): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.cancelCallNotification(callId);
}

/**
 * Post the incoming-call full-screen-intent for a call delivered over WS while
 * the app was alive in the background (no ntfy push fires then, and the React
 * overlay isn't visible). `payloadJson` is the call.invite envelope. No-op when
 * the native module is unavailable (iOS / before init).
 */
export async function presentNtfyIncomingCall(payloadJson: string): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.presentIncomingCall(payloadJson);
}

/**
 * Stop the active native incoming-call ring (CallRingtonePlayer), whichever call
 * owns it, + dismiss its notification. The ring is started natively when the FSI
 * notification is posted (backgrounded/locked) or by startNtfyIncomingCallRing;
 * the in-app overlay accept/decline path stops it here.
 * Fire-and-forget (must not block the ring/answer path); no-op when the native
 * module is unavailable (iOS / before init).
 */
export function stopNtfyIncomingCallRing(): void {
  void nativeModule?.stopIncomingCallRing();
}

/**
 * Start the native incoming-call ring (CallRingtonePlayer) directly — the SINGLE
 * ring source for JS-alive incoming calls (foreground overlay + backgrounded
 * alive). Replaces the old InCallManager ring, which double-sourced with the
 * native player and got ducked/cross-killed ("rings once then silent"). `callId`
 * becomes the ring's owner: no other call's cancel stops it, so dismissing
 * another call (one refused as busy) never silences this one. No-op when the
 * module is unavailable (iOS — CallKit owns the iOS ring).
 */
export function startNtfyIncomingCallRing(callId: string): void {
  void nativeModule?.startIncomingCallRing(callId);
}

/**
 * Start the camera/microphone foreground service so a call keeps capturing mic
 * (and camera, for video) while backgrounded — Android 14+ blocks bg capture
 * without a matching-typed FGS running first. Must be started BEFORE
 * getUserMedia, while the app is foregrounded. No-op when unavailable (iOS).
 */
export async function startNtfyCallMediaService(video: boolean): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.startCallMediaService(video);
}

/** Stop the call-media foreground service (on call end). No-op on iOS. */
export async function stopNtfyCallMediaService(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.stopCallMediaService();
}

/**
 * The call told to the system's call stack (CallTelecom.kt), or null where the module or its
 * functions are absent (iOS, or a binary built before them). Read once by the app's
 * `SystemCall.android`, which calls only what this returns.
 */
export interface NtfySystemCallBridge {
  supported(): boolean;
  otherCallLive(): boolean;
  appAudio(on: boolean): void;
  begin(
    token: number,
    kind: NtfySystemCallKind,
    video: boolean,
    speaker: boolean,
    otherCallLive: boolean,
  ): Promise<NtfySystemCallWord>;
  active(token: number): Promise<boolean>;
  speaker(token: number, on: boolean): Promise<void>;
  ringback(token: number, on: boolean): Promise<void>;
  unmute(token: number): Promise<void>;
  end(token: number, cause: "local" | "remote", tone: "none" | "busy" | "ended"): Promise<void>;
  endAny(why: string): Promise<void>;
  listen(listener: (e: NtfySystemCallEvent) => void): () => void;
}

export function ntfySystemCallBridge(): NtfySystemCallBridge | null {
  const m = nativeModule;
  if (
    !m ||
    typeof m.systemCallSupported !== "function" ||
    typeof m.systemCallOtherCallLive !== "function" ||
    typeof m.systemCallAppAudio !== "function" ||
    typeof m.systemCallBegin !== "function" ||
    typeof m.systemCallActive !== "function" ||
    typeof m.systemCallSpeaker !== "function" ||
    typeof m.systemCallRingback !== "function" ||
    typeof m.systemCallUnmute !== "function" ||
    typeof m.systemCallEnd !== "function" ||
    typeof m.systemCallEndAny !== "function"
  ) {
    return null;
  }
  const {
    systemCallSupported,
    systemCallOtherCallLive,
    systemCallAppAudio,
    systemCallBegin,
    systemCallActive,
    systemCallSpeaker,
    systemCallRingback,
    systemCallUnmute,
    systemCallEnd,
    systemCallEndAny,
  } = m;
  return {
    supported: () => systemCallSupported.call(m),
    otherCallLive: () => systemCallOtherCallLive.call(m),
    appAudio: on => systemCallAppAudio.call(m, on),
    begin: (token, kind, video, speaker, other) =>
      systemCallBegin.call(m, token, kind, video, speaker, other),
    active: token => systemCallActive.call(m, token),
    speaker: (token, on) => systemCallSpeaker.call(m, token, on),
    ringback: (token, on) => systemCallRingback.call(m, token, on),
    unmute: token => systemCallUnmute.call(m, token),
    end: (token, cause, tone) => systemCallEnd.call(m, token, cause, tone),
    endAny: why => systemCallEndAny.call(m, why),
    listen: listener => {
      const sub = m.addListener("onSystemCall", listener);
      return () => sub.remove();
    },
  };
}

/**
 * Arm/disarm Android Picture-in-Picture auto-enter for an active call. When
 * armed, the system shrinks the call Activity into a floating PiP window the
 * instant the user leaves the app (API 31+ setAutoEnterEnabled; always present
 * at minSdk 34). Call with true when a call connects, false on end. No-op on
 * iOS (the RTCView `iosPIP` prop handles iOS PiP natively).
 */
export async function setNtfyPipEnabled(enabled: boolean, aspectW = 3, aspectH = 4): Promise<void> {
  // Guard the method too (not just the module): a JS bundle hot-reloaded against
  // an older native binary that predates setPipEnabled would otherwise throw
  // "setPipEnabled is not a function". Matches the sibling guards in this file.
  if (typeof nativeModule?.setPipEnabled !== "function") return;
  await nativeModule.setPipEnabled(enabled, aspectW, aspectH);
}

/**
 * Expand out of an active Android PiP window (call ended while in PiP). No-op if
 * not in PiP / module absent (iOS dismisses its native PiP on stream end).
 */
export async function exitNtfyPip(): Promise<void> {
  if (typeof nativeModule?.exitPip !== "function") return;
  await nativeModule.exitPip();
}

/**
 * Arm the NATIVE Android PiP overlay for an active call. Rendered natively
 * because React doesn't re-render while the Activity is paused in PiP (the JS
 * timer froze + white). When the remote peer has live video, a native
 * SurfaceViewRenderer (own render thread → composites in PiP) shows the video;
 * otherwise an avatar + native duration timer. Shown/hidden by the native
 * PiP-mode listener. `startedAtMs` = call connect wall-clock (ms). `streamUrl` =
 * the remote MediaStream's react tag (toURL()) to resolve its VideoTrack; pass
 * undefined for audio-only. No-op on iOS / module absent.
 */
export async function armNtfyPipOverlay(
  name: string,
  startedAtMs: number,
  streamUrl?: string,
): Promise<void> {
  if (typeof nativeModule?.armPipOverlay !== "function") return;
  await nativeModule.armPipOverlay(name, startedAtMs, streamUrl);
}

/**
 * Update the remote-stream react tag on the live PiP overlay (audio→video
 * upgrade, or the remote video starting after PiP-enter). No-op on iOS / absent.
 */
export async function setNtfyPipStreamUrl(streamUrl?: string): Promise<void> {
  if (typeof nativeModule?.setPipStreamUrl !== "function") return;
  await nativeModule.setPipStreamUrl(streamUrl);
}

/**
 * A live call's steady tick, every `intervalMs`, that keeps running while the
 * Activity is paused (PiP, background) — React Native's JS timers stop there.
 * Android only: `null` when the module is absent (iOS, whose JS timers run in
 * the background of a call), so the caller uses its own timer there and never
 * mistakes a missing ticker for a running one. A build of this module without
 * the ticker throws: the call would be reaped in PiP without a word.
 */
export function startNtfyCallTicker(
  intervalMs: number,
  onTick: () => void,
  onError: (err: unknown) => void,
): (() => void) | null {
  if (!nativeModule) return null;
  const native = nativeModule;
  if (typeof native.startCallTicker !== "function") {
    throw new Error("anchat-ntfy: this build has no call ticker; rebuild the Android app");
  }
  const sub = native.addListener("onCallTick", () => onTick());
  native.startCallTicker(intervalMs).catch(onError);
  return () => {
    sub.remove();
    native.stopCallTicker().catch(onError);
  };
}

/**
 * The person the Android PiP window shows while it has no video: `name` (the
 * initials) and `picturePath`, a decrypted local file the app holds, or null for
 * the initials. No-op on iOS (its window is the RTCView's), absent module.
 */
export async function setNtfyPipPlaceholder(
  name: string,
  picturePath: string | null,
): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.setPipPlaceholder(name, picturePath);
}

/** Remove the native PiP overlay (call end). No-op on iOS / module absent. */
export async function disarmNtfyPipOverlay(): Promise<void> {
  if (typeof nativeModule?.disarmPipOverlay !== "function") return;
  await nativeModule.disarmPipOverlay();
}

/**
 * Subscribe to Android PiP-mode changes. `dismissed` is true when the user CLOSED
 * the PiP window (X/swipe, not expand) → the call UI ends the call. (The PiP
 * content itself is drawn by the native PipOverlay, not React.) Returns a
 * disposer; no-op disposer when the module is absent (iOS / pre-rebuild).
 */
export function addNtfyPipModeListener(
  listener: (e: { isInPip: boolean; dismissed: boolean }) => void,
): () => void {
  if (!nativeModule) return () => {};
  const sub = nativeModule.addListener("onPipModeChanged", listener);
  return () => sub.remove();
}

/** Show the current activity over the keyguard while a call is live. */
export async function setNtfyShowWhenLocked(enabled: boolean): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.setShowWhenLocked(enabled);
}

/**
 * Whether the app is exempt from battery optimization (Doze). Doze defers the
 * foreground service's network, delaying incoming-call delivery on an idle
 * device — the exemption is load-bearing for calls. Returns true on iOS /
 * when the module is absent (nothing to exempt).
 */
export async function isNtfyIgnoringBatteryOptimizations(): Promise<boolean> {
  if (!nativeModule) return true;
  return nativeModule.isIgnoringBatteryOptimizations();
}

/** Fire the system dialog requesting the Doze exemption. No-op when absent. */
export async function requestNtfyIgnoreBatteryOptimizations(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.requestIgnoreBatteryOptimizations();
}

/**
 * Whether the app may post full-screen-intent notifications (API 34+). FSI is
 * load-bearing for showing an incoming call on a LOCKED screen; without it the
 * CallStyle notification downgrades to a silent heads-up that the keyguard
 * suppresses. Returns true pre-34 / when the native method is absent (an
 * older build that predates this addition) — nothing to gate on.
 */
export async function canNtfyUseFullScreenIntent(): Promise<boolean> {
  if (typeof nativeModule?.canUseFullScreenIntent !== "function") return true;
  return nativeModule.canUseFullScreenIntent();
}

/**
 * Route the user to the per-app full-screen-intent settings toggle (API 34+).
 * No-op on iOS / when the native method is absent.
 */
export async function requestNtfyUseFullScreenIntent(): Promise<void> {
  if (typeof nativeModule?.requestUseFullScreenIntent !== "function") return;
  await nativeModule.requestUseFullScreenIntent();
}
