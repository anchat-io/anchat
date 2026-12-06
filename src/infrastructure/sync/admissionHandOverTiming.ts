/**
 * Where an admission's time goes, from the admin's tap to the newcomer's key
 * hand-over acknowledged: `admission.handover_timing`, one line per
 * hand-over row of the admission, logged when the hand-over is acknowledged.
 *
 * A test on a phone read `approve_to_sealed` 5110 ms against a hand-over
 * whose own work was 602 ms, and nothing said where the other 4.5 s went. They
 * were the admission's own send: the head read and the signing, then the approval
 * round trip, then the hand-over's own chain read. Each step is now a field:
 *
 *   tap_to_sign_ms         the tap to the outbox starting to sign the approval
 *   sign_ms                the signing, whole; of it:
 *     sign_head_fetch_ms     the group head read from the server
 *     sign_peer_trust_ms     identities of members never met, fetched (count beside)
 *   approve_rpc_ms         the last attempt of the approval to its acknowledgement
 *                          (`approve_sends`: how many attempts it took)
 *   own_link               what became of the approval's link locally (stored, held,
 *                          or why not: `recordOwnAdmissionLink`)
 *   ack_to_handover_ms     the approval acknowledged to the hand-over starting
 *   handover_prepare_ms    the hand-over's sealing (split in
 *                          `archiveCrypto.handover_timing`)
 *   handover_rpc_ms        the sealed hand-over sent to its acknowledgement
 *   approve_to_delivered_ms the tap to the hand-over acknowledged
 *
 * A MEASURE, NOT STATE: held in memory, so an app restarted between the steps, a
 * retried row, or a row whose parent was sent by another process reads `null`
 * for what it did not see — never 0, which would read as measured (architecture:
 * "A measurement that can be absent must never report zero").
 */

import { logger } from "@/infrastructure/logger";

/** How long a clock is kept for a step that never comes. */
const KEPT_MS = 10 * 60_000;

interface AdmissionClock {
  at: number;
  signStartedAt: number;
  signMs: number;
  headFetchMs: number | null;
  peerTrustMs: number | null;
  peerTrustFetches: number | null;
  /** When THIS attempt of the approval was sent: a resend moves it. */
  signedAt: number;
  sends: number;
  ackedAt: number | null;
  ownLink: string | null;
}

interface HandOverClock {
  at: number;
  parentOutboxId: string;
  /** The admin's tap, as the row carries it (`ArchiveAdmissionClock.started_ms`). */
  tapMs: number | null;
  startedAt: number;
  sealedAt: number | null;
}

export class AdmissionHandOverTiming {
  private readonly admissions = new Map<string, AdmissionClock>();
  private readonly handOvers = new Map<string, HandOverClock>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The approval's signing finished, about to be sent. */
  signed(
    outboxId: string,
    input: {
      startedAt: number;
      timing?: { head_fetch_ms: number; peer_trust_ms: number | null; peer_trust_fetches: number };
    },
  ): void {
    const now = this.now();
    this.prune(now);
    this.admissions.set(outboxId, {
      at: now,
      signStartedAt: input.startedAt,
      signMs: now - input.startedAt,
      headFetchMs: input.timing?.head_fetch_ms ?? null,
      peerTrustMs: input.timing?.peer_trust_ms ?? null,
      peerTrustFetches: input.timing?.peer_trust_fetches ?? null,
      signedAt: now,
      sends: 1,
      ackedAt: null,
      ownLink: null,
    });
  }

  /**
   * The approval, signed by an earlier attempt, is sent again (a transport
   * failure): its round trip is timed from now, not across the failure and the
   * backoff. A row this process never saw signed has no clock and gets none.
   */
  resent(outboxId: string): void {
    const clock = this.admissions.get(outboxId);
    if (!clock) return;
    clock.signedAt = this.now();
    clock.sends += 1;
  }

  /** The approval was acknowledged; `ownLink` is what became of its link here. */
  acked(outboxId: string, ownLink: string): void {
    const clock = this.admissions.get(outboxId);
    if (!clock) return;
    clock.ackedAt = this.now();
    clock.ownLink = ownLink;
  }

  /**
   * A hand-over row (child of `parentOutboxId`) began to be sealed. `tapMs` is
   * the admission's own clock, carried on the row (`ArchiveAdmissionClock`).
   */
  handOverStarted(outboxId: string, parentOutboxId: string | null, tapMs: number | null): void {
    if (!parentOutboxId || !this.admissions.has(parentOutboxId)) return;
    const now = this.now();
    this.handOvers.set(outboxId, {
      at: now,
      parentOutboxId,
      tapMs,
      startedAt: now,
      sealedAt: null,
    });
  }

  /** That hand-over is sealed and about to be sent. */
  handOverSealed(outboxId: string): void {
    const clock = this.handOvers.get(outboxId);
    if (clock) clock.sealedAt = this.now();
  }

  /** The hand-over was acknowledged: the line is logged. */
  handOverAcked(input: { outboxId: string; conversationId: string | null }): void {
    const hand = this.handOvers.get(input.outboxId);
    if (!hand) return;
    this.handOvers.delete(input.outboxId);
    const admission = this.admissions.get(hand.parentOutboxId);
    if (!admission) return;
    const now = this.now();
    logger.info("admission.handover_timing", {
      conversationId: input.conversationId,
      tap_to_sign_ms: hand.tapMs === null ? null : admission.signStartedAt - hand.tapMs,
      sign_ms: admission.signMs,
      sign_head_fetch_ms: admission.headFetchMs,
      sign_peer_trust_ms: admission.peerTrustMs,
      sign_peer_trust_fetches: admission.peerTrustFetches,
      approve_rpc_ms: admission.ackedAt === null ? null : admission.ackedAt - admission.signedAt,
      approve_sends: admission.sends,
      own_link: admission.ownLink,
      ack_to_handover_ms: admission.ackedAt === null ? null : hand.startedAt - admission.ackedAt,
      handover_prepare_ms: hand.sealedAt === null ? null : hand.sealedAt - hand.startedAt,
      handover_rpc_ms: hand.sealedAt === null ? null : now - hand.sealedAt,
      approve_to_delivered_ms: hand.tapMs === null ? null : now - hand.tapMs,
    });
  }

  private prune(now: number): void {
    for (const [id, clock] of this.admissions) {
      if (now - clock.at > KEPT_MS) this.admissions.delete(id);
    }
    for (const [id, clock] of this.handOvers) {
      if (now - clock.at > KEPT_MS) this.handOvers.delete(id);
    }
  }
}
