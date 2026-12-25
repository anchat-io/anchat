/**
 * A call's stored frames on a stack with no call manager.
 *
 * The headless mailbox pull (Android's background task, the iPhone's background wake) runs the
 * account's own stack for one pull and tears it down: no `CallManager`, no `CallSignaling`, so no
 * sink ever attaches to its `CallInbox`. A frame it settled there was gone — the mailbox had
 * acknowledged it, and the inbox's memory went with the stack: a missed ring recorded no MISSED
 * and posted no "Missed call", and a ring still ringing could not be answered when the app came.
 *
 * THE RULE, decided on the deposit's kind, its outer sender and its stored minute, before
 * anything is opened (a headless pull never holds up the deposits after a call's):
 *
 *   NO RING START  anything but a call HANDSHAKE from another account (a cancel, a reject, an
 *                  answer, ICE, an own sibling's `call.taken`): no ring can come of it on a stack
 *                  with no call. Dropped by name and settled, whatever its age.
 *   MAY BE LIVE    a handshake from another account stored less than `STALE_INVITE_MS` (+ the
 *                  minute's span) ago, and first seen by this phone less than
 *                  `HELD_RING_MAX_MS` ago (the server's minute and a hard bound of this phone's
 *                  own, so a clock behind the server cannot keep a ring live). It is settled out
 *                  of the mailbox and KEPT for the app, unopened (`held_for_app`,
 *                  `call_rings_held`): opening it would spend the one-time prekey the app needs.
 *                  The mailbox acknowledges in order and cannot skip one deposit, so a ring left
 *                  in it stopped every deposit behind it; kept here, it stops nothing. The
 *                  app's `CallInbox` hands it to the call manager when it attaches (a live ring
 *                  rings, a late one is a missed call there), or settles it as past (`settlePast`)
 *                  once the window has gone.
 *   PAST           older than that: no call it could start is still ringing. A ring (`call.ring`,
 *                  from an active contact this account does not block) is a MISSED call on this
 *                  device — the local row and the notice, as `CallManager` writes for a ring
 *                  opened too late; not while the account's calls are off.
 *                  Anything else is dropped by name. Either way the deposit is settled.
 *
 * A group ring (`group.seat`) past its window records nothing, as on the app's own path
 * (`meshCalls`: a stale seat is forgotten).
 *
 * A RING DECLINED ON THE NOTIFICATION (Android) comes before all of that. The ring's deposit is
 * found exactly, by the deposit id its seal named (`declinedRingOf`), and opened — no other
 * deposit is opened for it. Verified as the declined ring (a ring, of the declined call id), it is
 * answered with the decline, to the caller and the device the opened handshake proved: the
 * `call.reject` through the caller's door (`declinedRingAnswer.ts`), after this device's DECLINED
 * row and the account's word to its other devices. Never a missed row, never a notice. Whatever the answer came to, the
 * decline is settled in the ledger: an opened deposit cannot be opened again. A 1:1 ring only: a
 * group ring's decline needs the app's group calls and is left to the rule above.
 *
 * Logs carry outcomes only.
 */

import { STALE_INVITE_MS } from "@/calling/managers/constants";
import { doorFrame } from "@/data/crypto/v2/callFrame";
import { decodeCallEvent } from "@/data/crypto/v2/callEvent";
import { CallSessionStore, type CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import { logger } from "@/infrastructure/logger";
import type { PendingRingDecline } from "@/calling/native/callDeclineLedger";
import type { HeldCallRingRow } from "@/data/repositories/HeldCallRingRepository";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import type { InboundCallFrame } from "./CallInbox";
import type { DeclinedRing } from "./declinedRingAnswer";
import { declinedRingOf } from "./declinedRingMatch";

/** What the headless inbox decided for one stored frame. Both settle the deposit. */
export type HeadlessCallVerdict = "held_for_app" | "settled";

/** A kept ring is live at most this long after this phone first saw it. */
export const HELD_RING_MAX_MS = 2 * 60_000;

/**
 * True while a ring stored at `depositedMin`, first seen by this phone at `firstSeenMs`, may still
 * be one the person can answer: inside the server's minute window AND inside this phone's own hard
 * bound from its first sighting.
 */
export function ringMayBeLive(depositedMin: number, nowMs: number, firstSeenMs = nowMs): boolean {
  // The stored minute is floored: the deposit may be up to a minute younger than it says.
  // MUTATION: the server's minute alone — a phone clock behind the server holds it live.
  return (
    nowMs - (depositedMin * 60_000 + 60_000) < STALE_INVITE_MS &&
    nowMs - firstSeenMs < HELD_RING_MAX_MS
  );
}

export interface HeadlessRingDeps {
  callCrypto: Pick<CallCrypto, "open" | "selfDeviceId">;
  selfUserId: string;
  /** The caller's DM with this account when the caller is an active contact, else null. */
  activeContactConversation(userId: string): Promise<string | null>;
  /** The caller is blocked, or call-blocked, on this device. */
  blocked(userId: string): Promise<boolean>;
  /** The account's own `calls-off` record says calls are off: a ring is no missed call. */
  callsOff(): Promise<boolean>;
  /** The name this device holds for the caller, or null. */
  callerName(userId: string): Promise<string | null>;
  /** Records the MISSED row; answers whether a notice is owed (not for a call a sibling saw). */
  recordMissed(input: {
    callId: string;
    conversationId: string;
    media: "AUDIO" | "VIDEO";
    callerUserId: string;
    startedAtMs: number;
  }): Promise<{ noticeOwed: boolean }>;
  /**
   * Tells the missed call: started, not awaited to its end — its notice waits for the end of the
   * pull this judge runs inside (`noticeLateMissedCall`).
   */
  noticeMissed(input: { callId: string; callerName: string | null }): void | Promise<void>;
  /** Keeps a ring that may be live for the app (`call_rings_held`), unopened. */
  holdForApp(frame: InboundCallFrame, firstSeenMs: number): Promise<void>;
  /** The 1:1 rings declined on the notification and not settled yet, this account's. */
  pendingDeclines(): Promise<PendingRingDecline[]>;
  /** Sends a declined ring's `call.reject` through the caller's door; throws when it did not go. */
  answerDeclined(ring: DeclinedRing): Promise<void>;
  /** The account's word to its other devices that this device declined `callId`. Never throws. */
  sayDeclined(callId: string): Promise<void>;
  /** This device's DECLINED row of the ring. */
  recordDeclined(input: {
    callId: string;
    conversationId: string;
    media: "AUDIO" | "VIDEO";
    callerUserId: string;
    startedAtMs: number;
  }): Promise<void>;
  /** The decline of `callId` is done with: the ledger forgets it. */
  settleDecline(callId: string): Promise<void>;
  now?: () => number;
}

/** What became of a ring the person declined, found among the deposits. */
export type DeclinedRingOutcome =
  /** The decline went to the caller; DECLINED here. */
  | "answered"
  /** Opened, and not the declined ring (another call, or another caller or device): dropped. */
  | "not_the_ring"
  /** The caller is blocked, no active contact, or calls are off: nothing is sent, as in the app. */
  | "not_answerable"
  /** The decline could not be sent. */
  | "unsent"
  | "unopened";

/** The headless inbox's judge: one stored frame, one verdict. */
export class HeadlessCallJudge {
  private readonly now: () => number;

  constructor(private readonly deps: HeadlessRingDeps) {
    this.now = deps.now ?? Date.now;
  }

  async judge(frame: InboundCallFrame): Promise<HeadlessCallVerdict> {
    // MUTATION: every kind left while it may be live — a cancel holds up the page.
    if (!frame.handshake) {
      logger.info("call.inbox.headless_frame_dropped", { why: "no_ring_start" });
      return "settled";
    }
    if (frame.senderUserId === this.deps.selfUserId) {
      // An own sibling's `call.taken`: nothing to record on a device that did not take the call.
      logger.info("call.inbox.headless_frame_dropped", { why: "own_device" });
      return "settled";
    }
    // Before the rule: a ring the person declined is answered, never kept or missed.
    // MUTATION: judged by the rule — a declined ring is kept for the app (or missed), and the
    //   caller rings on until the app opens.
    if (await this.answerIfDeclined(frame)) return "settled";
    const now = this.now();
    // MUTATION: settled unkept while it may still ring — the app finds nothing to answer.
    if (ringMayBeLive(frame.depositedMin ?? 0, now)) {
      await this.deps.holdForApp(frame, now);
      logger.info("call.inbox.held_for_app", {});
      return "held_for_app";
    }
    await this.settlePast(frame);
    return "settled";
  }

  /**
   * A ring start whose window has gone: a missed call here when it is a contact's 1:1 ring,
   * nothing otherwise. The app's inbox calls it for a kept ring it finds past its window.
   */
  async settlePast(frame: InboundCallFrame): Promise<void> {
    try {
      // A declined ring past its window is the decline it was: DECLINED, never missed.
      if (await this.answerIfDeclined(frame)) return;
      await this.missedIfRing(frame);
    } catch (err) {
      logger.warn("call.inbox.headless_missed_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * The rings a headless pull kept for the app that were declined on the notification since:
   * answered, and no longer kept. The others stay for the app. Run before the pull, so a ring
   * kept by an earlier pull is found first. Answers how many it answered.
   */
  async answerKeptDeclines(kept: {
    list(): Promise<HeldCallRingRow[]>;
    remove(envelopeDigest: string): Promise<void>;
  }): Promise<number> {
    const pending = await this.directDeclines();
    if (pending.length === 0) return 0;
    let answered = 0;
    for (const row of await kept.list()) {
      const frame: InboundCallFrame = {
        senderUserId: row.sender_user_id,
        senderDeviceId: row.sender_device_id,
        envelope: fromBase64(row.envelope),
        handshake: true,
        via: "stored",
        depositedMin: row.deposited_min,
        ...(row.deposit_id ? { depositId: row.deposit_id } : {}),
      };
      const declined = declinedRingOf(frame, pending);
      if (!declined) continue;
      // Opened by the answer whatever it came to: the app could not open it again.
      if ((await this.answerDeclined(frame, declined)) === "answered") answered++;
      await kept.remove(row.envelope_digest);
    }
    return answered;
  }

  /**
   * The pending declines of 1:1 rings. A group ring's deposit is never opened here for its
   * decline: its seat is the app's group calls' to decline, and opened here it could not be.
   * MUTATION: every pending decline — a declined group ring is opened, and lost for the app.
   */
  private async directDeclines(): Promise<PendingRingDecline[]> {
    return (await this.deps.pendingDeclines()).filter(p => p.ring.kind === "direct");
  }

  /** True when `frame` was a ring declined on the notification, and was dealt with as one. */
  private async answerIfDeclined(frame: InboundCallFrame): Promise<boolean> {
    if (!frame.depositId) return false;
    const declined = declinedRingOf(frame, await this.directDeclines());
    if (!declined) return false;
    await this.answerDeclined(frame, declined);
    return true;
  }

  /**
   * Open the declined ring's deposit, verify it is that ring, and answer it with the decline.
   * Whatever it came to, the decline is spent with the deposit: once opened, nothing can open it
   * again, so the ledger's entry is settled and the outcome said by name. Logs carry it alone.
   */
  async answerDeclined(
    frame: InboundCallFrame,
    declined: PendingRingDecline,
  ): Promise<DeclinedRingOutcome> {
    const outcome = await this.answerOnce(frame, declined).catch((err: unknown) => {
      logger.warn("call.inbox.declined_ring_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
      return "unsent" as const;
    });
    // MUTATION: kept — an entry no deposit can ever answer is replayed at every start.
    await this.deps.settleDecline(declined.callId);
    if (outcome === "answered") logger.info("call.inbox.declined_ring", { outcome });
    else logger.warn("call.inbox.declined_ring", { outcome });
    return outcome;
  }

  private async answerOnce(
    frame: InboundCallFrame,
    declined: PendingRingDecline,
  ): Promise<DeclinedRingOutcome> {
    const sender = frame.senderUserId;
    const self = await this.deps.callCrypto.selfDeviceId();
    const store = new CallSessionStore();
    try {
      const opened = await this.deps.callCrypto.open(
        store,
        doorFrame(self, frame.envelope),
        sender,
        "handshake",
      );
      if (!opened.ok) return "unopened";
      const event = decodeCallEvent(new TextEncoder().encode(JSON.stringify(opened.data)));
      // The deposit is the one the seal named; what it says must be the ring declined. Its caller
      // and the caller's device are the handshake's own, verified as it opened.
      // MUTATION: not verified — a deposit under the declined ring's id that is another call is
      //   answered as the declined ring.
      if (
        event.type !== "call.ring" ||
        event.call_id !== declined.callId ||
        declined.ring.kind !== "direct"
      ) {
        return "not_the_ring";
      }
      // The ring's gates, as the app's (`CallSignaling.receiveHandshake`): a ring it would drop
      // is never answered, and nobody learns of the decline.
      const conversationId = (await this.deps.blocked(sender))
        ? null
        : (await this.deps.callsOff())
          ? null
          : await this.deps.activeContactConversation(sender);
      if (conversationId === null) return "not_answerable";
      // This device's DECLINED row first, as the app writes it when a declined ring opens
      // (`SignalingHandler.answerDeclinedInvite`): the ring it was tapped on is opened only now,
      // and the row stands whatever becomes of the frame.
      // MUTATION: missed recorded — the history shows a call the person declined as missed.
      await this.deps.recordDeclined({
        callId: declined.callId,
        conversationId,
        media: event.body.media,
        callerUserId: sender,
        startedAtMs: event.body.started_at_ms,
      });
      // The account's word before the caller's frame, as the app queues it.
      await this.deps.sayDeclined(declined.callId);
      await this.deps.answerDeclined({
        store,
        callId: declined.callId,
        callerUserId: sender,
        callerDeviceId: opened.senderDeviceId,
      });
      return "answered";
    } finally {
      store.clear();
    }
  }

  private async missedIfRing(frame: InboundCallFrame): Promise<void> {
    const sender = frame.senderUserId;
    if (sender === this.deps.selfUserId) {
      // An own sibling's `call.taken`: nothing to record on a device that did not take the call.
      logger.info("call.inbox.headless_frame_dropped", { why: "own_device" });
      return;
    }
    const self = await this.deps.callCrypto.selfDeviceId();
    const store = new CallSessionStore();
    try {
      const opened = await this.deps.callCrypto.open(
        store,
        doorFrame(self, frame.envelope),
        sender,
        "handshake",
      );
      if (!opened.ok) {
        logger.info("call.inbox.headless_frame_dropped", { why: `unopened:${opened.reason}` });
        return;
      }
      const event = decodeCallEvent(new TextEncoder().encode(JSON.stringify(opened.data)));
      if (event.type !== "call.ring") {
        logger.info("call.inbox.headless_frame_dropped", { why: "not_a_p2p_ring" });
        return;
      }
      if (await this.deps.blocked(sender)) {
        logger.info("call.inbox.headless_frame_dropped", { why: "caller_blocked" });
        return;
      }
      if (await this.deps.callsOff()) {
        logger.info("call.inbox.headless_frame_dropped", { why: "calls_off" });
        return;
      }
      const conversationId = await this.deps.activeContactConversation(sender);
      if (conversationId === null) {
        logger.info("call.inbox.headless_frame_dropped", { why: "caller_not_active_contact" });
        return;
      }
      const recorded = await this.deps.recordMissed({
        callId: event.call_id,
        conversationId,
        media: event.body.media,
        callerUserId: sender,
        startedAtMs: event.body.started_at_ms,
      });
      // A ring another device of the account already saw (`calls.seen`) was written seen.
      // MUTATION: noticed whatever — the person is told again of a call they saw.
      if (recorded.noticeOwed) {
        await this.deps.noticeMissed({
          callId: event.call_id,
          callerName: await this.deps.callerName(sender),
        });
      }
      logger.info("call.inbox.headless_missed_recorded", {});
    } finally {
      store.clear();
    }
  }
}
