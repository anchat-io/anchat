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
 * Logs carry outcomes only.
 */

import { STALE_INVITE_MS } from "@/calling/managers/constants";
import { doorFrame } from "@/data/crypto/v2/callFrame";
import { decodeCallEvent } from "@/data/crypto/v2/callEvent";
import { CallSessionStore, type CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import { logger } from "@/infrastructure/logger";
import type { InboundCallFrame } from "./CallInbox";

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
  now?: () => number;
}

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
      await this.missedIfRing(frame);
    } catch (err) {
      logger.warn("call.inbox.headless_missed_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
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
