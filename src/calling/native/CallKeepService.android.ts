/**
 * CallKeep Service — Android implementation over the ntfy call-notification
 * path (Android incoming calls).
 *
 * Android has no CallKit; the native incoming-call surface is the
 * full-screen-intent notification posted by the anchat-ntfy foreground
 * service (modules/anchat-ntfy — CallNotifications.kt). This class is the JS
 * half of that contract, satisfying the same ICallKeepService events the
 * overlay already consumes on iOS:
 *
 *  - live `onCallPush` module events (invite/cancel from the stream,
 *    accept/open from notification actions while JS is alive) and the
 *    persisted pending action (consumed once at init — the cold-start path,
 *    Android's analogue of iOS pendingAnswerCallUUID except the payload
 *    travels WITH the action so no cross-time stash is needed) both route
 *    into the SHARED CallManager.processIncomingInvite — the single converged
 *    entry point with the cancelled-callId + staleness guards. Accept then
 *    emits `callAnswered`, which the overlay routes to manager.acceptCall and
 *    the existing deferred-answer machinery (the SDP offer arrives via the
 *    caller's invite retransmit).
 *  - the notification's Decline is native: it takes the ring down, writes the
 *    decline to the native ledger and starts the headless task that sends it
 *    (`runHeadlessCallDecline`), which declines through
 *    `declineFromNotification`. The app replays every entry still held at
 *    its start and every foreground (`replayHeldDeclines`).
 *  - reportCallEnded(callId) cancels the native notification (id = callId),
 *    which also gives CallManager's unconditional ghost-ring dismissal on
 *    dropped invites a real effect on Android.
 *
 * While a call is live the MainActivity is allowed over the keyguard
 * (setShowWhenLocked) so the FSI-launched locked-device flow lands on the
 * in-app call UI; it is cleared on EVERY call end via the manager's
 * call:ended event — app content is never lock-screen-visible outside a call.
 *
 * react-native-callkeep / VoIP-PushKit are iOS-only and never bundled here
 * (Metro resolves this `.android` variant), which is what keeps Android boot
 * import-safe.
 */

import { logger } from "@/infrastructure/logger";
import { AppState } from "react-native";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import {
  addNtfyCallPushListener,
  addNtfyCallTaskRemovedListener,
  cancelNtfyCallNotification,
  consumePendingNtfyCallAction,
  armNtfyPipOverlay,
  setNtfyPipStreamUrl,
  disarmNtfyPipOverlay,
  exitNtfyPip,
  presentNtfyIncomingCall,
  setNtfyPipEnabled,
  setNtfyShowWhenLocked,
  settleNtfyCallLaunch,
  getNtfyCallLaunch,
  startNtfyCallMediaService,
  startNtfyIncomingCallRing,
  stopNtfyCallMediaService,
  stopNtfyIncomingCallRing,
  type NtfyCallPushEvent,
} from "anchat-ntfy";
import { EventEmitter } from "@/shared/EventEmitter";
import { CallState, type CallInvitePayload } from "../types/CallTypes";
import type { CallManager } from "../managers/CallManager";
import type { NativeDeclineOutcome } from "../managers/nativeDecline";
import type {
  ICallKeepService,
  NativeCallEnded,
  NotificationDeclineTaken,
} from "./CallKeepService.types";
import { declinedRingOfEntry, listCallDeclines, settleCallDecline } from "./callDeclineLedger";
import { MESH_DECLINE_HOLD_MS } from "../mesh/meshDeclines";
import { DIRECT_RING, type NativeRing } from "./callKitRing";
import { accountForWakeTag, ringAccountId, ringAccountOf } from "./ringAccount";

type SeatOutcome = "seated" | "refused" | "failed" | "not_ready";

/** How long the app's start waits for a replayed decline to reach its caller. */
const REPLAY_DELIVERY_MS = 25_000;

class CallKeepService extends EventEmitter implements ICallKeepService {
  private static instance: CallKeepService | null = null;

  private removePushListener: (() => void) | null = null;
  private removeTaskListener: (() => void) | null = null;
  private managerListenerAttached = false;
  private initialized = false;

  // callIds for which the full-screen-intent has already been posted. One
  // logical invite arrives via TWO paths (the WS calls topic AND the ntfy
  // push) ~130ms apart; without this guard each presentIncomingCall posts the
  // FSI again. Cleared on EVERY end path so a later call from the same person
  // is not silently de-duped and never surfaced.
  private presentedCallIds = new Set<string>();

  /** The notification's declines a replay is waiting on (`replayHeldDeclines`). */
  private replaysWaiting = new Set<string>();
  private removeForegroundListener: (() => void) | null = null;

  private constructor() {
    super();
  }

  static getInstance(): CallKeepService {
    if (!CallKeepService.instance) {
      CallKeepService.instance = new CallKeepService();
    }
    return CallKeepService.instance;
  }

  async initialize(): Promise<string | null> {
    if (this.initialized) return null;
    this.initialized = true;

    this.removePushListener = addNtfyCallPushListener(e => {
      void this.handleCallPush(e);
    });
    // Every return to the app replays the declines the ledger still holds: one whose task Android
    // refused to start, with the app's JS alive behind, is sent the moment the app is opened. The
    // app's standing, not the raw AppState: a photo picked is no return.
    // MUTATION: at the start only — a refused start beside a live JS waits for the next cold start.
    this.removeForegroundListener = onAppStanding(edge => {
      if (edge === "return") void this.replayHeldDeclines().catch(() => undefined);
    });
    // Swiped away from Recents during a call: the call ends as a hang-up. Straight to the
    // manager, not through a screen: the Activity, and every screen with it, is gone.
    // MUTATION: not heard — the call runs on with no screen and an open microphone.
    this.removeTaskListener = addNtfyCallTaskRemovedListener(() => {
      void (async () => {
        const { peekCallManager } = await import("../managers/CallManager");
        await peekCallManager()?.endedByTaskRemoval();
      })().catch((err: unknown) =>
        logger.warn("call.task_removed_end_failed", { error: String(err) }),
      );
    });

    // No VoIP token on Android — push identity is the ntfy topic, registered
    // by useOramaPushRegistration. The persisted cold-start notification
    // action is deliberately NOT consumed here: at this point the overlay has
    // not yet attached its callAnswered/call:state_changed listeners, and a
    // synchronous seat+emit would fire into zero listeners (lost accept, call
    // seated with no UI). The overlay calls flushPendingCallActions() at the
    // END of its init, after ALL wiring.
    return null;
  }

  /**
   * Cold-start path: the user acted on the incoming-call notification while
   * JS was dead; the trampoline persisted action + full payload. Stale
   * payloads are dropped by the shared isStaleInvite guard inside
   * processIncomingInvite.
   */
  async flushPendingCallActions(): Promise<void> {
    try {
      const pending = await consumePendingNtfyCallAction();
      if (pending) {
        console.log("[CallKeepService.android] Consuming pending call action:", pending.action);
        await this.handleCallPush({ event: pending.action, payload: pending.payload });
      }
    } catch (err) {
      console.error("[CallKeepService.android] Pending call action failed:", err);
    }
    await this.replayHeldDeclines().catch((err: unknown) =>
      logger.warn("call.notification_decline_replay_failed", {
        error: err instanceof Error ? err.name : "unknown",
      }),
    );
  }

  /**
   * Every Decline the notification's ledger still holds, declined again through the manager: at
   * the app's start (`flushPendingCallActions`) and at every foreground. An entry stays until its
   * decline went, so this is what carries one its task could not send — Android refused to start
   * the task, the process died under it, the network was gone — and a ring posted before the
   * first unlock, opened only here, whose real call id is marked declined only now. Not one whose
   * task runs in this process now, nor one a replay is still waiting on. Not waited for: the app
   * is in front and its timers run; each entry is settled once its decline reached the caller.
   * A second decline of the same ring is harmless: the caller drops a replayed reject.
   * MUTATION: entries whose task started skipped — a task that could not settle leaves its decline
   *   to nothing, and the ring, opened later, is missed.
   */
  async replayHeldDeclines(): Promise<void> {
    const { declineTaskRunning } = await import("../delivery/runHeadlessCallDecline");
    for (const entry of await listCallDeclines()) {
      if (declineTaskRunning(entry.callId) || this.replaysWaiting.has(entry.callId)) continue;
      // A group ring's decline is owed only as long as such a ring can ring: past that, the
      // server's ring window settled it (MISSED), and nothing here can send it any more.
      // MUTATION: replayed whatever its age — a group decline is declined and pulled again at
      //   every foreground for a day.
      if (
        declinedRingOfEntry(entry)?.ring.kind === "mesh" &&
        Date.now() - entry.at > MESH_DECLINE_HOLD_MS
      ) {
        await settleCallDecline(entry.callId);
        continue;
      }
      logger.info("call.notification_decline_replayed", { callId: entry.callId, ran: entry.ran });
      const taken = await this.declineFromNotification(entry.payload).catch((err: unknown) => {
        logger.warn("call.notification_decline_replay_failed", {
          callId: entry.callId,
          error: err instanceof Error ? err.name : "unknown",
        });
        return undefined;
      });
      if (taken === undefined) continue;
      if (taken === null) {
        // Nothing this phone can read of the ring: there is nothing to send, ever.
        await settleCallDecline(entry.callId);
        continue;
      }
      const { settleWhenDelivered } = await import("./notificationDecline");
      this.replaysWaiting.add(entry.callId);
      void settleWhenDelivered(entry.callId, taken, REPLAY_DELIVERY_MS).finally(() =>
        this.replaysWaiting.delete(entry.callId),
      );
    }
  }

  // ===========================================================================
  // Call push routing (mirror of iOS handleVoIPNotification)
  // ===========================================================================

  private async handleCallPush(e: NtfyCallPushEvent): Promise<void> {
    try {
      const parsed = this.parseEnvelope(e.payload);
      if (!parsed) {
        console.warn("[CallKeepService.android] Invalid call push payload:", e.event);
        return;
      }
      // A ring posted before the phone's first unlock (`ring.unopened_locked`)
      // names no call: its notification is under the ring's locked id, and the app opens `r`
      // itself now that it runs (the phone is unlocked).
      const payload = await this.openLockedRing(parsed, e.payload);
      if (!payload) return;

      switch (e.event) {
        case "call.ended": {
          // Cancel push. The notification is already cancelled natively; the
          // JS side must end an already-seated RINGING call. The callEnded
          // emit (→ overlay → manager.ringEndedFromPush, for the CURRENT call)
          // fires only when the seated call IS this callId — a late cancel
          // for an older call must never kill a newer one. markCallIdCancelled
          // covers the unseated case (blocks invite retransmits).
          this.reportCallEnded(payload.callId);
          try {
            const { getCallManager } = await import("../managers/CallManager");
            const manager = getCallManager();
            // The seal's caller must be the call's, or the
            // seal this account's own (another device of ours took it).
            const current = manager.getCurrentCall();
            const own = payload.callerId === manager.getUserId();
            if (
              current?.callId === payload.callId &&
              !own &&
              payload.callerId !== "" &&
              current.callerId !== payload.callerId
            ) {
              logger.warn("call.ring_end_caller_mismatch", {});
              return;
            }
            manager.markCallIdCancelled(payload.callId);
            // The account's own seal is its word that another device answered: kept even when
            // the caller's ring end has already stopped the ring here (it may come first), so
            // that ring is not kept as missed.
            if (own) manager.noteTakenElsewhere(payload.callId);
            // The cancel is for the ring window only (the server sends none for
            // a completed call). A call this device has already answered is
            // not ended by one: a sibling's decline racing this device's answer would otherwise hang up the call in progress. A call
            // that really ended reaches it over its own signaling.
            // `ringEnd`: the other side ended the ring, and whether it was this account's own
            // word (another device of it answered). Without it the overlay read the end as this
            // user's hang-up, and a call answered on the other phone was kept here as missed,
            // with a missed-call notice.
            if (current?.callId === payload.callId && current.state === CallState.RINGING) {
              const ended: NativeCallEnded = {
                callId: payload.callId,
                callUUID: payload.callId,
                ringEnd: { own },
              };
              this.emit("callEnded", ended);
            }
          } catch {
            // Manager not ready — nothing is seated; the native cancel +
            // notification dismissal already did everything needed.
          }
          return;
        }
        case "call.answered": {
          // Another device of this account answered. The native side
          // already stopped the ring and took the notification down; a call
          // seated here ends if it is still ringing (CallManager decides).
          try {
            const { getCallManager } = await import("../managers/CallManager");
            await getCallManager().answeredElsewhere(payload.callId, null);
          } catch (err) {
            // Manager not ready: nothing is seated, and the native side has
            // already done everything a push-rung device needs.
            logger.info("call.answered_before_manager", {
              callId: payload.callId,
              error: String(err),
            });
          }
          return;
        }
        case "call.invite": {
          // Foreground live invite: seat the call — the Android in-app
          // incoming modal renders on RINGING and AndroidCallAudioDriver
          // rings. Same-callId invites reconcile inside processIncomingInvite
          // (WS + push double-delivery is expected).
          await this.seatCall(payload);
          return;
        }
        case "open": {
          // The full-screen intent fired on a locked device (or the user tapped
          // the notification). The call is STILL RINGING — not answered — so we
          // must NOT dismiss the notification here: CallNotifications.cancel stops
          // the native CallRingtonePlayer, which is now the SINGLE ring source, so
          // dismissing on "open" silenced the ring the instant the screen came up
          // (the "rings briefly then stops when the screen opens" bug). Just seat
          // the call; the notification + ring are dismissed on the REAL action —
          // accept/decline (stopTone → stopActiveRing → cancel) or remote end
          // (call.ended → reportCallEnded → cancel) — so a lingering Decline can't
          // outlive the answer either.
          await this.seatCall(payload);
          this.discardPersistedDuplicate();
          await this.settleLaunch(parsed.callId);
          return;
        }
        case "accept": {
          const outcome = await this.seatCall(payload);
          if (outcome === "not_ready") {
            // Answered before this process could seat anything — the boot race.
            // The persisted copy is the only record that the user answered:
            // kept, flushPendingCallActions replays it once the overlay is
            // wired. Discarding it, as this did, dropped the answer without a
            // trace.
            logger.warn("call.notification_accept_deferred", { callId: payload.callId });
            return;
          }
          if (outcome === "refused" || outcome === "failed") {
            // Seated nothing: busy, cancelled, stale, not for this account, or
            // the seat threw (logged by seatCall). The answer is spent —
            // replayed later it would answer a call the caller has already
            // been told is busy or over, or fail the same way again.
            logger.warn("call.notification_accept_refused", {
              callId: payload.callId,
              outcome,
            });
            this.discardPersistedDuplicate();
            await this.settleLaunch(parsed.callId);
            return;
          }
          if (this.listenerCount("callAnswered") === 0) {
            // Seated, and nobody to answer it: the app's screen is being built again (Android
            // ended the React tree of the swiped app, not its JS, and the overlay wires its
            // listeners only once it mounts). An emit now went nowhere and the persisted copy was
            // discarded, so the call had to be accepted twice (Pixel). The
            // copy is kept: the overlay replays it for this call once it is wired
            // (`flushPendingCallActionFor`). The notification is NOT cancelled here: its native
            // cancel also clears the persisted copy (`clearPendingIfMatches`), which then left the
            // overlay nothing to replay (Pixel: still accepted twice). The
            // replay's own accept cancels it, a moment later.
            logger.info("call.notification_accept_kept_for_overlay", { callId: payload.callId });
            return;
          }
          void cancelNtfyCallNotification(payload.callId);
          this.emit("callAnswered", { callId: payload.callId, callUUID: payload.callId });
          this.discardPersistedDuplicate();
          await this.settleLaunch(parsed.callId);
          return;
        }
        default:
          console.warn("[CallKeepService.android] Unknown call push event:", e.event);
      }
    } catch (err) {
      console.error("[CallKeepService.android] handleCallPush failed:", err);
    }
  }

  /**
   * A notification action was handled live (the trampoline launched the app while this JS
   * listened): the launch is settled by what the manager holds now. No manager is no seated
   * call. An Accept deferred for the boot race or kept for the overlay is not settled here: the
   * overlay's replay settles it (GlobalCallOverlay). `launchCallId` is the action's own call id as
   * the notification named it (the raw envelope's, before a locked ring is opened): the id the
   * trampoline began the launch under, so a settle never ends another call's launch.
   */
  private async settleLaunch(launchCallId: string): Promise<void> {
    let seated = false;
    try {
      const { getCallManager } = await import("../managers/CallManager");
      seated = getCallManager().isInCall();
    } catch (err) {
      logger.info("call.launch_settle_no_manager", { error: String(err) });
    }
    await this.settleCallLaunch(launchCallId, seated);
  }

  /**
   * The payload of a ring the phone posted before its first unlock, opened now: the real call's
   * id and caller, the locked notification taken down. Any other payload is handed back as it
   * is. Null when the ring does not open (said by name; its notification goes).
   */
  private async openLockedRing(
    payload: CallInvitePayload,
    raw: string,
  ): Promise<CallInvitePayload | null> {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return payload;
    }
    if (data.ringState !== "unopened_locked" || typeof data.r !== "string") return payload;
    const lockedId = payload.callId;
    void cancelNtfyCallNotification(lockedId);
    try {
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const { ringFromWire } = await import("@/data/crypto/v2/ringSeal");
      const opened = await getLocalFirstInfra().callDoors.openRingSeal(ringFromWire(data.r));
      if (!opened || opened.phase !== "start" || opened.callKind !== "p2p") {
        logger.warn("call.ring_locked_unopened", {});
        return null;
      }
      logger.info("call.ring_locked_opened", {});
      return {
        ...payload,
        callId: opened.callId,
        callerId: opened.callerUserId,
        callType:
          opened.media === "VIDEO" ? ("VIDEO" as CallInvitePayload["callType"]) : payload.callType,
        timestamp: opened.startedAtMs,
      };
    } catch (err) {
      logger.warn("call.ring_locked_unopened", {
        error: err instanceof Error ? err.name : "unknown",
      });
      return null;
    }
  }

  /**
   * Seat the call through the SHARED converged entry point.
   *
   * - `seated`: the call is current after the attempt (freshly seated OR
   *   already seated by the WS invite — both answerable).
   * - `refused`: the manager ran and seated nothing (busy, cancelled, stale,
   *   not for this account).
   * - `failed`: the manager threw while seating it.
   * - `not_ready`: there is no manager to ask yet (boot race).
   *
   * Refused and not-ready were one `false`, and they call for opposite things:
   * an Answer that could not be seated yet must be kept for replay, one that
   * was refused must not be.
   */
  private async seatCall(payload: CallInvitePayload): Promise<SeatOutcome> {
    let manager: CallManager;
    try {
      const { getCallManager } = await import("../managers/CallManager");
      manager = getCallManager();
    } catch (err) {
      // CallManager not initialized yet (boot race). The WS signaling invite
      // (caller retransmits every 3s) re-seats once bootstrap completes, and an
      // Answer is kept for replay by the caller of this (see "accept").
      logger.warn("call.seat_manager_not_ready", { callId: payload.callId, error: String(err) });
      return "not_ready";
    }
    try {
      this.attachManagerListeners(manager);
      await manager.processIncomingInvite(payload);
    } catch (err) {
      // The manager ran and failed — not the boot race, and nothing a replay
      // of the same invite would cure.
      logger.error("call.seat_failed", { callId: payload.callId, error: String(err) });
      return "failed";
    }
    // NB: the over-keyguard grant lives in CallManager.processIncomingInvite
    // (the converged incoming entry) so it fires for the live-WS RINGING path
    // too, not just this notification-action path. Cleared on call end there.
    return manager.getCurrentCall()?.callId === payload.callId ? "seated" : "refused";
  }

  /**
   * Live notification actions persist a pending-action copy BEFORE
   * dispatching (the trampoline cannot know whether JS is alive). When the
   * live event WAS handled here, that copy must not survive to the next boot
   * — a stale accept would replay against a dead call (bounded by the
   * isStaleInvite guard, but pointless work). Read-and-discard.
   */
  private discardPersistedDuplicate(): void {
    void this.discardPendingCallActions();
  }

  /**
   * Drain and DISCARD any persisted pending call action WITHOUT handling it.
   * Called on a non-cold-start init (account switch within a live process): a
   * persisted action belongs to the previous session/account, so replaying it
   * would seat a phantom call on the new account (a stale accept from account A
   * seated a dead, NO_ANSWER-timing-out call on a freshly-switched account B).
   * Read-and-drop, no seat, no emit.
   */
  /**
   * The persisted action, replayed only when it names `callId` (the live manager's call);
   * any other is dropped by name. See the interface for why.
   */
  async flushPendingCallActionFor(callId: string): Promise<void> {
    const pending = await consumePendingNtfyCallAction();
    if (!pending) return;
    const named = this.parseEnvelope(pending.payload)?.callId ?? null;
    if (named !== callId) {
      logger.info("callKeep.android.pending_action_dropped", {
        action: pending.action,
        reason: named === null ? "unreadable" : "another_call",
      });
      return;
    }
    logger.info("callKeep.android.pending_action_replayed", { action: pending.action });
    await this.handleCallPush({ event: pending.action, payload: pending.payload });
  }

  async discardPendingCallActions(): Promise<void> {
    await consumePendingNtfyCallAction().catch(() => {});
  }

  pendingCallLaunchId(): string | null {
    return getNtfyCallLaunch()?.callId ?? null;
  }

  async settleCallLaunch(callId: string, seated: boolean): Promise<void> {
    logger.info("call.launch_settle", { seated });
    await settleNtfyCallLaunch(callId, seated);
  }

  /**
   * The notification's Decline, from the ring's payload as the ledger kept it: the ring opened
   * (a ring posted before the first unlock is opened now), the account it is for on this phone,
   * and the manager's decline (`declineCall`). The launch the notification began for this ring
   * (an Open, then a Decline from the shade) is settled. Null when the payload names no ring this
   * phone can read.
   */
  async declineFromNotification(payloadJson: string): Promise<NotificationDeclineTaken | null> {
    const parsed = this.parseEnvelope(payloadJson);
    if (!parsed) {
      logger.warn("call.notification_decline_unreadable", {});
      return null;
    }
    // A ring posted before the first unlock opens only with the account's stack: none yet is no
    // answer about the ring, and the decline is kept for a later replay, never settled.
    // MUTATION: read as unopened — a decline made before the app's stack was built is dropped.
    if (await this.lockedWithoutStack(payloadJson)) throw new LockedRingNoStackError();
    const payload = await this.openLockedRing(parsed, payloadJson);
    if (!payload) return null;
    const account = await this.recipientOf(payloadJson);
    const ring = ringOfInvite(payload);
    const outcome = await this.declineCall(payload.callId, account, ring);
    if (ring.kind === "direct") await this.holdDeclineOnManager(payload.callId, account);
    if (outcome === "held") logger.warn("call.native_decline", { callId: payload.callId, outcome });
    else logger.info("call.native_decline", { callId: payload.callId, outcome });
    await this.settleLaunch(parsed.callId);
    return { callId: payload.callId, account, ring, outcome };
  }

  /** A ring posted before the first unlock, with no account stack up to open it. */
  private async lockedWithoutStack(payloadJson: string): Promise<boolean> {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(payloadJson) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (data.ringState !== "unopened_locked") return false;
    const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
    return tryGetLocalFirstInfra() === null;
  }

  /**
   * The ring stays declined on this account's manager for as long as the ledger holds its decline
   * (`CallManager.holdNotificationDecline`), not the 60 s of a remembered id: its deposit may be
   * opened much later. No manager yet: its seat reads the ledger itself.
   */
  private async holdDeclineOnManager(callId: string, account: string | null): Promise<void> {
    const { peekCallManager } = await import("../managers/CallManager");
    const manager = peekCallManager();
    if (!manager || (account !== null && account !== manager.getUserId())) return;
    manager.holdNotificationDecline(callId);
  }

  /**
   * The manager's decline of a ring. A decline is a decline whether or not this process holds
   * the call: the call manager's entry takes a seated call through the reject (server first,
   * then the frame), records one it does not hold from the id alone, and holds one made before
   * the manager existed until it does. The caller hears it either way, instead of ringing out to
   * NO_ANSWER. Says what became of it: the ledger's entry is settled only once the decline is no
   * longer owed (`settleWhenDelivered`). A failure is the caller's to see, and the entry stays.
   */
  private async declineCall(
    callId: string,
    account: string | null,
    ring: NativeRing,
  ): Promise<NativeDeclineOutcome> {
    const { declineFromNativeSurface } = await import("../managers/CallManager");
    return declineFromNativeSurface(callId, account, ring);
  }

  /**
   * The account the ring is for on this phone (`ringAccount.ts`): the account `CallNotifications`
   * mapped the tag to when it opened the ring, else the tag `t` mapped now. No wake names an
   * account. Null — said by name — when the tag maps nowhere or the table cannot be
   * read: the decline then goes to the manager's own account path (`declineFromNativeSurface`).
   */
  private async recipientOf(payloadJson: string): Promise<string | null> {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(payloadJson) as Record<string, unknown>;
    } catch {
      logger.warn("call.ring_account_unread", { why: "envelope_unparseable" });
      return null;
    }
    const account = await ringAccountOf(data, { accountForTag: accountForWakeTag });
    if (account.kind === "tag_unknown" || account.kind === "tag_store_unreadable") {
      logger.warn("call.ring_account_unread", { why: account.kind });
    }
    return ringAccountId(account);
  }

  /**
   * Clear the over-keyguard grant + dismiss any leftover notification on
   * EVERY call end, whatever path ended it (hangup, reject, timeout, error).
   * Attached once to the manager instance.
   */
  private attachManagerListeners(manager: {
    on(event: string, handler: (data: { call?: { callId?: string } }) => void): unknown;
  }): void {
    if (this.managerListenerAttached) return;
    this.managerListenerAttached = true;
    manager.on("call:ended", ({ call }) => {
      // Over-keyguard grant is cleared in CallManager.endCallInternal (every end
      // path, every seat path). Here we only clean up the native notification.
      if (call?.callId) {
        this.presentedCallIds.delete(call.callId);
        void cancelNtfyCallNotification(call.callId);
      }
    });
  }

  /** Mirror of iOS parseNotificationPayload over the ntfy JSON envelope. */
  private parseEnvelope(payloadJson: string): CallInvitePayload | null {
    try {
      const data = JSON.parse(payloadJson) as Record<string, unknown>;
      if (!data.callId || typeof data.callId !== "string") return null;
      // The wake names no `callType`:
      // whether it carries video is `hasVideo`, and the kind of call is
      // `callKind`: "p2p" a 1:1 ring, "mesh" a group call's.
      // No conversation type any more, and nothing else rings by this wake (a
      // Space never does): a ring of any other kind is a wake built wrong. A 1:1
      // call's cancel and answered wakes carry no kind (only the callId is read).
      const ring = data.type === "call.invite" || data.type === "group_call.invite";
      const knownKind = data.callKind === "p2p" || data.callKind === "mesh";
      if (data.callKind === undefined ? ring : !knownKind) {
        logger.warn("callKeep.android.call_wake_unknown_kind", {
          callKind: typeof data.callKind === "string" ? data.callKind : null,
        });
        return null;
      }
      const mesh = data.callKind === "mesh";
      // A mesh ring's invitation: its decline names it. Only the ring
      // carries one: a mesh cancel / answered wake names the call alone, and is
      // still a mesh wake (MeshRing refuses to seat a ring without it).
      const ringId =
        mesh && typeof data.startedAt === "string" && data.startedAt !== "" ? data.startedAt : null;
      const isGroupCall = false;
      const callType = data.hasVideo === true ? "VIDEO" : "AUDIO";
      // `timestamp` feeds CallManager.isStaleInvite. The envelope carries the
      // SERVER dispatch time (ms); Date.now() is the last resort only —
      // stamping locally would mark every push "fresh" and disable the guard.
      const startedAtMs =
        typeof data.startedAt === "string" ? Date.parse(data.startedAt) : Number.NaN;
      return {
        ...(mesh ? { callKind: "mesh" as const, ...(ringId ? { ringId } : {}) } : {}),
        callId: data.callId,
        conversationId: (data.conversationId as string) || "",
        callerId: (data.callerId as string) || (data.callerUserId as string) || "",
        // A wake names no caller: CallManager takes the name from the
        // contact this device holds, and nothing here may stand in for one.
        callerName: typeof data.callerName === "string" ? data.callerName : undefined,
        callType: callType as CallInvitePayload["callType"],
        isGroupCall,
        sdpOffer: data.sdpOffer as string | undefined,
        timestamp:
          (typeof data.timestamp === "number" && data.timestamp) ||
          (Number.isFinite(startedAtMs) && startedAtMs) ||
          Date.now(),
      };
    } catch {
      return null;
    }
  }

  // ===========================================================================
  // ICallKeepService surface
  // ===========================================================================

  startCall(callId: string): string {
    return callId;
  }

  presentIncomingCall(payload: {
    callId: string;
    callerName?: string;
    isVideo: boolean;
    ringId?: string | null;
  }): string {
    // Dedupe the FSI per callId: the WS invite + the ntfy push both reach the
    // ring path ~130ms apart, and posting the full-screen-intent twice fires it
    // twice. Cleared on every end path (call:ended / reportCallEnded / cleanup)
    // so a fresh call from the same person after the first ends still surfaces.
    if (this.presentedCallIds.has(payload.callId)) {
      return payload.callId;
    }
    this.presentedCallIds.add(payload.callId);
    // Foreground: the in-app GlobalCallOverlay modal owns the ring — nothing to
    // post. Background-but-alive (the invite arrived over WS, JS is running, no
    // ntfy push fired because the live WS already delivered it, and the React
    // modal isn't visible): post the CallStyle full-screen-intent so the user
    // can actually see/answer it. Killed/Doze is covered by the ntfy-push path
    // (CallNotifications.handleInvite). Native dedups by callId against any
    // ntfy-posted notification. Fire-and-forget; never blocks the ring path.
    if (AppState.currentState !== "active") {
      // The envelope this side's own Accept and Open read back (`parseEnvelope`): a ring
      // names its kind, or its Accept is refused as a wake built wrong.
      // Native keeps the notification a ring it opened already posted (`presentIncoming`).
      const mesh = typeof payload.ringId === "string" && payload.ringId !== "";
      void presentNtfyIncomingCall(
        JSON.stringify({
          type: mesh ? "group_call.invite" : "call.invite",
          callId: payload.callId,
          callerName: payload.callerName,
          hasVideo: payload.isVideo,
          callKind: mesh ? "mesh" : "p2p",
          ...(mesh ? { startedAt: payload.ringId } : {}),
        }),
      );
    }
    return payload.callId;
  }

  startCallMediaService(payload: { isVideo: boolean }): void {
    // Keep the mic (and camera, for video) capturing while the call is
    // backgrounded — Android 14+ kills bg capture without a matching-typed
    // foreground service running first. Fire-and-forget; the call must not block
    // on it. Idempotent native-side (re-start updates the FGS type).
    void startNtfyCallMediaService(payload.isVideo);
  }

  stopCallMediaService(): void {
    void stopNtfyCallMediaService();
  }

  setPipEnabled(enabled: boolean, isVideo: boolean): void {
    // Arm/disarm system PiP auto-enter: when armed, leaving the app shrinks the
    // call Activity into a floating PiP window. Aspect: video → portrait 3:4
    // (the remote person), audio → square 1:1 (avatar). Fire-and-forget.
    void setNtfyPipEnabled(enabled, isVideo ? 3 : 1, isVideo ? 4 : 1);
  }

  exitPip(): void {
    // Expand out of an active PiP window (call ended while in PiP) so it closes.
    void exitNtfyPip();
  }

  armPipOverlay(payload: { name: string; startedAtMs: number; streamUrl?: string }): void {
    // Native PiP overlay shown while in PiP (works while paused, unlike the RN
    // view tree): live video via SurfaceViewRenderer when streamUrl resolves a
    // remote track, else avatar+timer. Fire-and-forget.
    void armNtfyPipOverlay(payload.name, payload.startedAtMs, payload.streamUrl);
  }

  updatePipStream(streamUrl?: string): void {
    void setNtfyPipStreamUrl(streamUrl);
  }

  setShowWhenLocked(enabled: boolean): void {
    // Grant/clear the over-keyguard flag on the (current or next-resumed)
    // MainActivity. Fire-and-forget; parked natively until an Activity exists.
    void setNtfyShowWhenLocked(enabled);
  }

  disarmPipOverlay(): void {
    void disarmNtfyPipOverlay();
  }

  stopIncomingCallRing(): void {
    // Stop the native ring (CallRingtonePlayer) started when the FSI notification
    // was posted while backgrounded/locked. The overlay-accept path leaves
    // RINGING without going through any cancel() chokepoint, so the audio driver
    // calls this on stopTone. No-op natively if nothing is ringing.
    stopNtfyIncomingCallRing();
  }

  startIncomingCallRing(callId: string): void {
    // The SINGLE ring source for an incoming call on Android (foreground overlay
    // AND backgrounded-alive). The native CallRingtonePlayer holds RINGTONE audio
    // focus so it isn't ducked; idempotent, so it coexists with the ntfy-push /
    // FSI path that starts the same player. Replaces the old InCallManager ring,
    // which double-sourced the native player → ducked + Vibration.cancel
    // cross-killed ("rings once then silent").
    startNtfyIncomingCallRing(callId);
  }

  reportOutgoingConnecting(): void {}
  reportCallConnected(): void {}

  reportCallEnded(callId: string): void {
    // Dismiss the native incoming-call notification + suppress re-rings from
    // late invite retransmits. Idempotent; also invoked unconditionally by
    // CallManager.processIncomingInvite when it drops a cancelled/stale invite.
    // Deliberately does NOT clear the over-keyguard grant: a late cancel for
    // an OLDER callId must not strip it from a different live call — the
    // manager's call:ended listener (attachManagerListeners) clears it on
    // every real ending.
    this.presentedCallIds.delete(callId);
    void cancelNtfyCallNotification(callId);
  }

  endCall(callId: string): void {
    this.reportCallEnded(callId);
  }

  endAllCalls(): void {}
  setOnHold(): void {}
  setMuted(): void {}
  /** A locked ring is opened by the app itself on Android (`handleCallPush`): nothing to adopt. */
  adoptLockedRing(_rHash: string, _callId: string, _callerUserId: string, _name: string): boolean {
    return false;
  }

  /** Android ends a ring natively from its `ring.end` wake (`CallNotifications`): never here. */
  endRingFromPush(_ring: {
    callId: string;
    ringId: string;
    callerUserId: string;
    ownDevice: boolean;
  }): boolean {
    return false;
  }

  updateDisplay(): void {}

  async checkAudioSession(): Promise<boolean> {
    return false;
  }

  getVoIPToken(): string | null {
    return null;
  }

  hasActiveCalls(): boolean {
    return false;
  }

  cleanup(): void {
    this.removePushListener?.();
    this.removePushListener = null;
    this.removeTaskListener?.();
    this.removeTaskListener = null;
    this.removeForegroundListener?.();
    this.removeForegroundListener = null;
    this.initialized = false;
    this.managerListenerAttached = false;
    this.presentedCallIds.clear();
    this.removeAllListeners();
  }
}

// =============================================================================
// Export
// =============================================================================

export function getCallKeepService(): ICallKeepService {
  return CallKeepService.getInstance();
}

export default CallKeepService;

/** A ring posted before the first unlock cannot be opened yet: no account stack is up. */
export class LockedRingNoStackError extends Error {
  constructor() {
    super("a ring posted before the first unlock opens only with the account's stack");
    this.name = "LockedRingNoStackError";
  }
}

/**
 * The ring a parsed call push names, for its decline: a group ring
 * goes the group-call route from what the push said, never tried as 1:1 first.
 */
function ringOfInvite(payload: CallInvitePayload): NativeRing {
  return payload.callKind === "mesh" && payload.ringId
    ? { kind: "mesh", ringId: payload.ringId }
    : DIRECT_RING;
}
