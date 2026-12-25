/**
 * Where a call's frames come in (12).
 *
 * Two roads, one inbox:
 *
 *   STORED   a call-kind deposit (0x12 / 0x13 / 0x14) pulled from this device's mailbox: the
 *            deposit pipeline opened its outer layer and hands it here (`deposited`), with no
 *            message row and no transaction — a call's sessions live in memory, with the call.
 *   RELAYED  a `relay` wake on the mailbox topic (`mailbox.relay`): the server publishes it with
 *            `oh.PublishWake`, so the frame is the WakeUp's `ids` (`{mailbox_id, blob}`), and the
 *            client's wire event carries the WakeUp as its `data` (`unwrapEventFrame`). The blob
 *            is a deposit sealed to this device. Dropped UNOPENED unless this device has a ringing
 *            or live call: a relay is never stored and nothing else can want it.
 *
 * The same blob may come both ways (the answer): the second is dropped by its
 * digest before any session is stepped. What a frame says is the attached sink's
 * (`CallSignaling`): it opens the envelope with the call's sessions and judges the frame's
 * counter (`CallFrameCounter`, `CALL_FRAME_REPLAYED`).
 *
 * A stored frame that arrives while no sink is attached — a push woke the app and the pull ran
 * before the call manager was built — is held in memory for `UNATTACHED_HOLD_MS` and handed over
 * at the attach: the mailbox has already acknowledged it, so this is its only copy. Relayed frames
 * are never held.
 *
 * A stack that will never have a sink — the headless mailbox pull's, torn down after one pull —
 * is told so (`serveHeadless`), and its stored frames go to the `HeadlessCallJudge` instead of the
 * hold: a ring start that may still be live is KEPT for the app in
 * the account's database (`call_rings_held`, unopened), every other call frame is dropped, and a
 * past ring is recorded as missed on this device. Every one of them is settled, so a call's
 * deposit never holds up the deposits after it. The app's inbox hands the kept rings to its sink
 * when it attaches, in order, before anything that arrives after the attach; one whose window has
 * gone meanwhile is settled as past by the judge it serves past rings with (`servePastRings`).
 *
 * Logs carry counts and outcomes only.
 */

import { sha256 } from "@/data/crypto/core";
import { fromBase64, toHex } from "@/data/crypto/utils/encoding";
import { openDeposit, type OpenedDeposit } from "@/data/crypto/v2/deposit";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import type { DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import { logger } from "@/infrastructure/logger";
import type { HeldCallRingRow } from "@/data/repositories/HeldCallRingRepository";
import { isCallDepositKind, RELAY_MAX_BYTES } from "./callWire";
import { ringMayBeLive, type HeadlessCallJudge, type HeadlessCallVerdict } from "./headlessRing";

/** One call frame as the sink receives it: the envelope, and who the deposit's hint says sent it. */
export interface InboundCallFrame {
  /** UNTRUSTED until the envelope opens on a session of that account (or its handshake verifies). */
  senderUserId: string;
  senderDeviceId: string;
  envelope: Uint8Array;
  handshake: boolean;
  via: "stored" | "relayed";
  /** The minute the server stored it (stored frames). */
  depositedMin?: number;
  /**
   * The deposit's id as `mailbox.pull` stated it (stored frames; absent for a ring an older build
   * kept): what a ring declined on the notification is found by (`declinedRingOf`). Never logged.
   */
  depositId?: string;
}

/** The calling side's reader of frames (`CallSignaling`). */
export interface CallFrameSink {
  /** This device has a call ringing or live: only then is a relayed frame opened. */
  hasCall(): boolean;
  receive(frame: InboundCallFrame): Promise<void>;
}

export interface CallInboxDeps {
  /** This device's delivery keys (the pipeline's). */
  deliveryKeys(): Promise<DeliveryKeyRing>;
  /** This device's own mailbox, or null before it registered one. */
  ownMailboxId(): Promise<string | null>;
  /** The rings a headless pull kept for the app (`HeldCallRingRepository`). */
  heldRings?: {
    list(): Promise<HeldCallRingRow[]>;
    remove(envelopeDigest: string): Promise<void>;
  };
  now?: () => number;
}

/** How long a stored frame waits for a sink (a cold start's call manager). */
export const UNATTACHED_HOLD_MS = 60_000;
const HELD_MAX = 64;
const SEEN_MAX = 512;

export class CallInbox {
  private sink: CallFrameSink | null = null;
  private held: { frame: InboundCallFrame; at: number }[] = [];
  /** Digests of blobs already handed on: the same blob stored and relayed counts once. */
  private readonly seen = new Set<string>();
  private readonly now: () => number;
  /**
   * Every hand-over runs after the one before it: frames held for a cold start
   * are handed in the order they came, so a held `call.cancel` follows its ring, and a frame that
   * arrives while the held ones are being handed waits behind them.
   */
  private lane: Promise<void> = Promise.resolve();
  /** Set on a stack that will never have a sink (the headless pull's). */
  private headless: HeadlessCallJudge | null = null;
  /** What settles a kept ring found past its window at the attach (the app's stack). */
  private pastRings: HeadlessCallJudge | null = null;

  constructor(private readonly deps: CallInboxDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * This stack has no call manager and never will (the headless mailbox pull's): its stored
   * frames are judged by `judge` instead of held for a sink that never comes. Set before the
   * stack's first pull.
   */
  serveHeadless(judge: HeadlessCallJudge): void {
    if (this.sink) throw new Error("call inbox: a stack with a call sink is not headless");
    this.headless = judge;
  }

  /** Whether the attached sink holds a call ringing or live (none attached: no). */
  hasCall(): boolean {
    return this.sink?.hasCall() ?? false;
  }

  /** The judge a kept ring found past its window is settled by (the app's stack). */
  servePastRings(judge: HeadlessCallJudge): void {
    this.pastRings = judge;
  }

  /** The sink frames go to from now on; the stored frames held for it are handed over. */
  attach(sink: CallFrameSink): () => void {
    if (this.headless) throw new Error("call inbox: a headless stack takes no call sink");
    this.sink = sink;
    const held = this.held.splice(0);
    const fresh = held.filter(h => this.now() - h.at <= UNATTACHED_HOLD_MS);
    if (held.length !== fresh.length) {
      logger.info("call.inbox.held_expired", { dropped: held.length - fresh.length });
    }
    // MUTATION: `void this.hand(...)` per frame — the held frames race, and a cancel
    // judged before its ring leaves the callee ringing.
    for (const h of fresh) void this.hand(sink, h.frame);
    // The rings a headless pull kept, on the lane before anything that comes after the attach,
    // so a frame of the call one of them starts never overtakes it.
    // MUTATION: not read — a ring the headless pull settled is never rung nor missed.
    this.lane = this.lane.then(() => this.handKeptRings(sink));
    return () => {
      if (this.sink === sink) this.sink = null;
    };
  }

  /**
   * A call-kind deposit the pipeline opened (outer layer only). Answers `held_for_app` for a
   * headless stack's may-be-live ring (kept in the database for the app), `settled` otherwise.
   * Either way the pipeline settles the deposit and goes on.
   */
  async deposited(
    opened: OpenedDeposit,
    at: { depositedMin: number; depositId: string },
  ): Promise<HeadlessCallVerdict> {
    if (!isCallDepositKind(opened.kind)) {
      throw new Error(`call inbox: kind 0x${opened.kind.toString(16)} is no call kind`);
    }
    if (this.headless) {
      // Not remembered as seen: a ring kept for the app is the app's to open.
      return this.headless.judge({
        senderUserId: opened.senderUserId,
        senderDeviceId: opened.senderDeviceId,
        envelope: opened.body,
        handshake: opened.kind === DEPOSIT_KIND.CALL_HANDSHAKE,
        via: "stored",
        depositedMin: at.depositedMin,
        // MUTATION: not handed on — a ring declined on the notification is never found.
        depositId: at.depositId,
      });
    }
    if (this.alreadySeen(opened.body)) {
      logger.info("call.inbox.duplicate_dropped", { via: "stored" });
      return "settled";
    }
    const frame: InboundCallFrame = {
      senderUserId: opened.senderUserId,
      senderDeviceId: opened.senderDeviceId,
      envelope: opened.body,
      handshake: opened.kind === DEPOSIT_KIND.CALL_HANDSHAKE,
      via: "stored",
      depositedMin: at.depositedMin,
      depositId: at.depositId,
    };
    const sink = this.sink;
    if (!sink) {
      this.held.push({ frame, at: this.now() });
      if (this.held.length > HELD_MAX) this.held.shift();
      logger.info("call.inbox.held_for_sink", { held: this.held.length });
      return "settled";
    }
    await this.hand(sink, frame);
    return "settled";
  }

  /**
   * A `relay` wake's data: the WakeUp `oh.PublishWake` publishes (`{topic, seq, type, ids,
   * server_timestamp}`), the frame under `ids` (`{mailbox_id, blob}`). Never throws.
   */
  async relayed(wake: unknown): Promise<void> {
    const sink = this.sink;
    // MUTATION: opened with no call here — anyone holding a door could make this device open
    // (and its sessions judge) a stream of frames for nothing.
    if (!sink || !sink.hasCall()) {
      logger.info("call.inbox.relay_dropped_no_call", {});
      return;
    }
    // MUTATION: read at the top level of the WakeUp — every relayed frame is
    // malformed, and a call's answer, ICE, end and the whole group call are lost.
    const ids = (wake as { ids?: unknown } | null)?.ids;
    const d = ids as { mailbox_id?: unknown; blob?: unknown } | null | undefined;
    if (!d || typeof d.mailbox_id !== "string" || typeof d.blob !== "string") {
      logger.warn("call.inbox.relay_malformed", {});
      return;
    }
    try {
      const mine = await this.deps.ownMailboxId();
      if (mine === null || d.mailbox_id !== mine) {
        // Another device's mailbox of this account: the topic is the account's.
        return;
      }
      const blob = fromBase64(d.blob);
      if (blob.length > RELAY_MAX_BYTES) {
        logger.warn("call.inbox.relay_oversize", {});
        return;
      }
      const opened = openDeposit(blob, mine, await this.deps.deliveryKeys());
      if (!isCallDepositKind(opened.kind)) {
        logger.warn("call.inbox.relay_not_a_call", {});
        return;
      }
      if (this.alreadySeen(opened.body)) {
        logger.info("call.inbox.duplicate_dropped", { via: "relayed" });
        return;
      }
      await this.hand(sink, {
        senderUserId: opened.senderUserId,
        senderDeviceId: opened.senderDeviceId,
        envelope: opened.body,
        handshake: opened.kind === DEPOSIT_KIND.CALL_HANDSHAKE,
        via: "relayed",
      });
    } catch (err) {
      logger.warn("call.inbox.relay_unopenable", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * Every ring a headless pull kept: a live one to the sink, one past its window (the server's
   * minute, or two minutes since this phone first saw it) to the past-ring judge, each removed once
   * it is through. Runs on the lane. Never throws: a failure is named and the row stays for the
   * next attach.
   */
  private async handKeptRings(sink: CallFrameSink): Promise<void> {
    const store = this.deps.heldRings;
    if (!store) return;
    let rows: HeldCallRingRow[];
    try {
      rows = await store.list();
    } catch (err) {
      logger.error("call.inbox.kept_rings_unread", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    for (const row of rows) {
      const frame: InboundCallFrame = {
        senderUserId: row.sender_user_id,
        senderDeviceId: row.sender_device_id,
        envelope: fromBase64(row.envelope),
        handshake: true,
        via: "stored",
        depositedMin: row.deposited_min,
        ...(row.deposit_id ? { depositId: row.deposit_id } : {}),
      };
      try {
        if (ringMayBeLive(row.deposited_min, this.now(), row.first_seen_ms)) {
          if (this.alreadySeen(frame.envelope)) {
            logger.info("call.inbox.duplicate_dropped", { via: "kept" });
          } else {
            await sink.receive(frame);
            logger.info("call.inbox.kept_ring_handed", { live: true });
          }
        } else if (this.pastRings) {
          await this.pastRings.settlePast(frame);
          logger.info("call.inbox.kept_ring_handed", { live: false });
        } else {
          // A stack that settles no past ring keeps it: removing it would lose a missed call.
          logger.warn("call.inbox.kept_ring_unjudged", {});
          continue;
        }
        await store.remove(row.envelope_digest);
      } catch (err) {
        logger.error("call.inbox.kept_ring_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** True when this envelope was handed on already (and remembers it otherwise). */
  private alreadySeen(envelope: Uint8Array): boolean {
    const digest = toHex(sha256(envelope));
    if (this.seen.has(digest)) return true;
    this.seen.add(digest);
    if (this.seen.size > SEEN_MAX) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }

  /** Queues the frame on the lane; resolves once the sink has judged it. */
  private hand(sink: CallFrameSink, frame: InboundCallFrame): Promise<void> {
    const turn = this.lane.then(async () => {
      try {
        await sink.receive(frame);
      } catch (err) {
        logger.error("call.inbox.receive_failed", {
          via: frame.via,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    this.lane = turn;
    return turn;
  }
}
