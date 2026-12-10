/**
 * The contact rule on the RECIPIENT's device (the recipient's half).
 *
 * No server sees who asks whom, so no server can refuse a Free account's request to a
 * Premium one: the sender's own app refuses it (`requestDm`'s `requireContactTier`), and a
 * modified app would not. So the recipient judges every request it receives by the one rule
 * (`contactRequestTiers.json`, `canSendContactRequestTo`), on the requester's tier as the
 * namespace SIGNED it: the tier certificate `door.profile` answers through the reply door the
 * request carries (a contact door), verified under the build's pinned key.
 *
 * - **Exempt, judged at the apply** (`requestTierVerdict(null, own)`): a request through a
 *   friend QR door (the server's word on the door, `OpenedDmEvent.doorKind`: consent given in
 *   person), and every request to an account that every tier may ask (a Free one).
 * - **Otherwise the request lands hidden** (`tier_check: "pending"` on the contact record, no
 *   conversation laid, so no list, badge or notification shows it) and this pass judges it:
 *   allowed → the conversation is laid and it is an ordinary request; refused → closed silently,
 *   as a block's decline (`announce: false`): the requester learns nothing and its request stays
 *   "sent" on its side.
 * - **Never shown on a guess.** No verified certificate (no door, the read failed, none in the
 *   answer, a certificate that does not verify, this account's own tier not known here): it
 *   stays hidden and is asked again at the next pass; still unjudged one door epoch after it
 *   arrived, it is dropped by name (`dm_request.tier_unjudged_dropped`), closed as a refusal.
 * - **A build that pins no tier key judges nothing, and drops nothing.** No certificate can be
 *   verified without the pin (`TIER_KEY_NOT_PINNED`, `tierKeyPin.ts`): that is this build's
 *   fact, not the requester's, so it is never read as "unproved" — the request stays hidden,
 *   held past the epoch, and the missing pin is said by its own name
 *   (`dm_request.tier_key_not_pinned`) until a build that pins the key judges it.
 *
 * The pass is an online READ (`door.profile`), never an outbox write, and never inside the
 * open's transaction: each verdict is written in its own transaction, against the record as it
 * stands then (a sibling's judgement, an accept or a close that came meanwhile wins).
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { DOOR_EPOCH_MS } from "@/config/deliveryTiming";
import type { Tier } from "@/features/subscription/types";
import type { TierCert } from "@/data/crypto/v2/tierCert";
import { TierKeyError } from "@/data/crypto/v2/tierKeyPin";
import {
  REQUEST_TIER_CHECK_WANTED,
  requestTierVerdict,
  type IncomingRequestDeps,
} from "@/core/use-cases/dm/requestDm";
import { closeWithin, nowOf, projectDm } from "@/core/use-cases/dm/dmRelation";
import { readContact, type ContactBody } from "./doorKeeper";
import type { DoorProfileReading } from "./doorProfile";

/** How long a request may wait hidden for its requester's tier: one door epoch, its reply door's life. */
export const REQUEST_TIER_WAIT_MS = DOOR_EPOCH_MS;

export { REQUEST_TIER_CHECK_WANTED, requestTierVerdict };

export interface RequestTierJudgeDeps extends IncomingRequestDeps {
  /** `door.profile` through the contact door held of the peer (the request's reply door). */
  profiles: { read(peerUserId: string): Promise<DoorProfileReading> };
  /**
   * Verify a certificate under the build's pinned key at now, its start allowed the
   * clock skew, and keep it (`TierCertService.remember`): false when it does not
   * verify. Throws when no key is pinned.
   */
  verifyCert(cert: TierCert): Promise<boolean>;
}

export interface RequestTierPassResult {
  allowed: number;
  refused: number;
  unjudged: number;
  dropped: number;
  /** Held unjudged because this build pins no tier key: never dropped for it. */
  heldNoKey: number;
}

/** What proves the requester's tier: a verified certificate, nothing, or no key to verify with. */
type RequesterTier = { kind: "proved"; tier: Tier } | { kind: "unproved" } | { kind: "no-key" };

const isNoPin = (err: unknown): boolean =>
  err instanceof TierKeyError && err.code === "TIER_KEY_NOT_PINNED";

/** The hidden requests this account holds now: peer and record. */
async function pendingRequests(
  deps: RequestTierJudgeDeps,
): Promise<Array<{ peerUserId: string; contact: ContactBody }>> {
  const held = await deps.db.runInTransaction(tx => deps.doors.listContacts(["requested_in"], tx));
  return held.filter(h => h.contact.tier_check === "pending");
}

/** The record still holds this very request hidden (no sibling, accept or close moved it). */
function stillPending(now: ContactBody | null, asked: ContactBody): now is ContactBody {
  return (
    now !== null &&
    now.state === "requested_in" &&
    now.tier_check === "pending" &&
    now.conversation_id === asked.conversation_id &&
    now.generation === asked.generation
  );
}

/**
 * One pass over every hidden request: each judged on a fresh `door.profile` read, its verdict
 * written in its own transaction. A read that fails is said and leaves the request hidden; the
 * pass goes on with the next one.
 */
export async function judgeRequestTiers(
  deps: RequestTierJudgeDeps,
): Promise<RequestTierPassResult> {
  const result: RequestTierPassResult = {
    allowed: 0,
    refused: 0,
    unjudged: 0,
    dropped: 0,
    heldNoKey: 0,
  };
  for (const { peerUserId, contact } of await pendingRequests(deps)) {
    result[await judgeOne(deps, peerUserId, contact)] += 1;
  }
  if (result.heldNoKey > 0) {
    // MUTATION: logged as a failed read — a build's missing pin read as the requester's fault.
    logger.warn("dm_request.tier_key_not_pinned", { held: result.heldNoKey });
  }
  if (Object.values(result).some(n => n > 0)) {
    logger.info("dm_request.tier_pass", { ...result });
  }
  return result;
}

async function judgeOne(
  deps: RequestTierJudgeDeps,
  peer: string,
  asked: ContactBody,
): Promise<keyof RequestTierPassResult> {
  // Read first: whether this build CAN judge decides whether the wait may end in a drop.
  const requester = await verifiedRequesterTier(deps, peer);
  // MUTATION: a missing pin read as "unproved" — every request to a paid account dropped.
  if (requester.kind === "no-key") return "heldNoKey";
  // MUTATION: no bound — a request whose requester's tier is never proved stays hidden for ever.
  if (requester.kind === "unproved" && nowOf(deps) - asked.state_at >= REQUEST_TIER_WAIT_MS) {
    const closed = await deps.db.runInTransaction(async tx => {
      const now = await readContact(tx, peer);
      if (!stillPending(now, asked)) return false;
      await closeWithin(tx, deps, peer, now, "declined", { announce: false });
      return true;
    });
    if (!closed) return "unjudged";
    logger.warn("dm_request.tier_unjudged_dropped", { waited_ms: nowOf(deps) - asked.state_at });
    return "dropped";
  }
  const proved = requester.kind === "proved" ? requester.tier : null;
  return deps.db.runInTransaction(async tx => {
    const now = await readContact(tx, peer);
    // A sibling judged it, it was accepted (a request of ours to them), or it closed.
    if (!stillPending(now, asked)) return "unjudged";
    const own = await deps.ownTier(tx);
    const verdict = requestTierVerdict(proved, own);
    if (verdict === "unjudged") {
      logger.info("dm_request.tier_unjudged", {
        requester_known: proved !== null,
        own_known: own !== null,
      });
      return "unjudged";
    }
    if (verdict === "refused") {
      // Silent, as a block's decline: nothing is said to them.
      // MUTATION: announced — a modified client learns the recipient's tier from the refusal.
      await closeWithin(tx, deps, peer, now, "declined", { announce: false });
      logger.info("dm_request.tier_refused_in", { requester_tier: proved, own_tier: own });
      return "refused";
    }
    await allowWithin(tx, deps, peer, now);
    return "allowed";
  });
}

/**
 * The request becomes an ordinary one: the check cleared on the record, the conversation laid
 * (a request card, the requests badge).
 */
async function allowWithin(
  tx: Tx,
  deps: RequestTierJudgeDeps,
  peer: string,
  contact: ContactBody,
): Promise<void> {
  const { tier_check: _judged, ...allowed } = contact;
  await deps.records.put("contact", peer, allowed, tx);
  await projectDm(tx, {
    selfUserId: deps.selfUserId,
    peerUserId: peer,
    conversationId: contact.conversation_id,
    state: "requested_in",
    at: new Date(contact.state_at).toISOString(),
  });
}

/**
 * The requester's tier as its certificate proves it; `unproved` when nothing proves it (no
 * contact door, a failed read, no certificate in the answer, one that does not verify), each
 * said; `no-key` when this build pins no tier key, so nothing could be verified (the read keeps
 * the certificate it got, `DoorProfiles.read`, and that is where the missing pin surfaces first).
 */
async function verifiedRequesterTier(
  deps: RequestTierJudgeDeps,
  peer: string,
): Promise<RequesterTier> {
  let reading: DoorProfileReading;
  try {
    reading = await deps.profiles.read(peer);
  } catch (err) {
    if (isNoPin(err)) return { kind: "no-key" };
    logger.warn("dm_request.tier_read_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return { kind: "unproved" };
  }
  if (reading.kind === "no-door") {
    logger.info("dm_request.tier_no_door", {});
    return { kind: "unproved" };
  }
  if (reading.tierCert === null) {
    logger.info("dm_request.tier_cert_absent", {});
    return { kind: "unproved" };
  }
  let verified: boolean;
  try {
    verified = await deps.verifyCert(reading.tierCert);
  } catch (err) {
    if (isNoPin(err)) return { kind: "no-key" };
    throw err;
  }
  // MUTATION: the answer's plain `tier` believed — a door's unsigned word decides the rule.
  if (!verified) {
    logger.warn("dm_request.tier_cert_refused", {});
    return { kind: "unproved" };
  }
  return { kind: "proved", tier: reading.tierCert.tier };
}
