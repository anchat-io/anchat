/**
 * This device's delivery keys, held between pages.
 *
 * Every mailbox page read the ring afresh: this device's identity and credential (two reads on
 * the write connection, each a turn behind the sync's writes) and three Keychain items, each
 * opened and its ML-KEM pair derived again from its seed (Pixel: a page of
 * one or two deposits took 2.8-3.8 s). The ring changes only when:
 *
 * - a renewal of this device's credential is ADOPTED (`OWN_CREDENTIAL_RENEWED`, the one writer:
 *   `reviewOwnRoster` → `adoptRenewal`): the pending key becomes current at the next read;
 * - the previous key reaches its retention (`ringUntilMs`): it is erased at the next read;
 * - the account changes (another seed signed in: `accountOf` differs).
 *
 * So the ring is kept until the first of these, and never past it: the renewal invalidates it
 * (`invalidate`, wired to the event, a command so it fires at its commit even in a coalescing
 * batch), the retention by the clock, the account by the key it was read under. A read in flight
 * while it is invalidated is answered to its caller but not kept (`generation`). Not a cache of
 * anything rendered: a ring held one page too long after an adoption would refuse every deposit
 * sealed to the new key as unopenable, which is why nothing but these facts ends it — and why a
 * new fact that changes the keys must invalidate here too (`delivery-key-memo.test.ts`).
 */

import type { DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import { logger } from "@/infrastructure/logger";

export interface DeliveryKeyRead {
  ring: DeliveryKeyRing;
  /** When the ring stops being the store's by the clock alone (a retention), or null. */
  ringUntilMs: number | null;
}

export interface DeliveryKeyMemoDeps {
  /** The ring read and brought in line with the credential (`reconcileDeliveryKeysHeld`). */
  read: () => Promise<DeliveryKeyRead>;
  /** The account the ring belongs to now (the signed-in seed's root id), or null. */
  accountOf: () => string | null;
  nowMs: () => number;
}

export class DeliveryKeyMemo {
  private held: { ring: DeliveryKeyRing; untilMs: number | null; account: string } | null = null;
  private inFlight: { promise: Promise<DeliveryKeyRing>; generation: number } | null = null;
  private generation = 0;

  constructor(private readonly deps: DeliveryKeyMemoDeps) {}

  /** The ring: the one held while it stands, else read (one read at a time). */
  async ring(): Promise<DeliveryKeyRing> {
    const account = this.deps.accountOf();
    const h = this.held;
    if (
      h &&
      account !== null &&
      h.account === account &&
      (h.untilMs === null || this.deps.nowMs() < h.untilMs)
    ) {
      return h.ring;
    }
    this.held = null;
    if (this.inFlight && this.inFlight.generation === this.generation) return this.inFlight.promise;
    const generation = this.generation;
    const promise = (async () => {
      const read = await this.deps.read();
      // Kept only if nothing invalidated it while it was read, for the account it was read under.
      // MUTATION: kept regardless — a read that began before an adoption holds the old ring.
      if (generation === this.generation && account !== null && this.deps.accountOf() === account) {
        this.held = { ring: read.ring, untilMs: read.ringUntilMs, account };
      }
      return read.ring;
    })();
    const entry = { promise, generation };
    this.inFlight = entry;
    try {
      return await promise;
    } finally {
      if (this.inFlight === entry) this.inFlight = null;
    }
  }

  /** The keys changed (`why`: a renewal adopted, the account's stack ending): read again. */
  invalidate(why: string): void {
    this.generation += 1;
    const had = this.held !== null;
    this.held = null;
    this.inFlight = null;
    logger.info("delivery.keys_memo_invalidated", { why, held: had });
  }
}
