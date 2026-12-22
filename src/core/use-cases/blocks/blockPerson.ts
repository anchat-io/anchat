/**
 * Block and unblock a person: the server never learns
 * whom.
 *
 * A person block used to be a server row naming both accounts
 * (`user_blocks`), judged by the server on every write between them, and
 * `blocks.reconcile` told the blocked account who had blocked it. Now:
 *
 *   BLOCK X   the `block:X` record (sealed to our own devices) · every door we
 *             handed X revoked (`door.revoke`, door ids only: "U closed k
 *             doors") · the call grant key rotated, so X's grant stops working
 *             and every other contact is handed a new one in the same pass ·
 *             the profile epoch taken back eagerly (ProfileDistribution reads the
 *             block from the record's projection, `blocked_changed`). No
 *             `dm.close` is sent: a block is never announced. X's deposits are
 *             dropped after opening (the certificate names X).
 *   UNBLOCK X the record says unblocked · when the relation is still `active`,
 *             X is handed a door again: through an open door of theirs, or, when
 *             none is open, through their intro door from the last hand-over
 *             (an intro-handshake, one intro token). With neither, the person
 *             is reached again by a private lookup of their name or their
 *             pair code — `needsLookup`.
 *
 * What X sees of a block is exactly what it sees of a phone away for a week:
 * its deposits wait for a door (AWAITING_DOOR), its calls are refused
 * CALL_GRANT_STALE / CALL_NOT_A_CONTACT. The server's single DOOR_CLOSED exists
 * for this.
 */
import type { Tx } from "@/infrastructure/db";
import type { ReachOutcome } from "@/infrastructure/delivery/doorKeeper";
import { logger } from "@/infrastructure/logger";
import { DomainError } from "@/core/use-cases/messages";
import {
  blockedByRecord,
  readContact,
  type DoorKeeper,
} from "@/infrastructure/delivery/doorKeeper";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { markSharedPrivateGroupsForRotation } from "@/core/use-cases/groups/senderKeyRotationOwed";

export interface BlockPersonDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  records: Pick<AccountRecords, "put">;
  doors: DoorKeeper;
  selfUserId: string;
  /** The clock the doors are judged by, the one the door keeper itself is given. */
  now(): number;
  /**
   * This device's own sender chains: a block rotates the key of every private
   * group shared with the peer at its next send, and the new key is not handed to them.
   */
  senderKeys: Pick<SenderKeyRepository, "markRotationOwed">;
  /** A 1:1 call with them that is ringing or live ends here and now, after the commit. */
  endCallsOnBlock(blockerUserId: string, blockedUserId: string, scope: "USER"): Promise<void>;
  /**
   * An unblocked contact with nothing of theirs open to us is reached again at once, after the
   * unblock's commit (`DoorKeeper.reachNow` with the name lookup). Absent: told "needs-lookup".
   */
  reach?(peerUserId: string): Promise<ReachOutcome>;
}

/** What the person is told after an unblock: the connection's state, never left unsaid. */
export type UnblockResult =
  /** Nothing stood. */
  | "not-blocked"
  /** Unblocked; no chat with them to resume. */
  | "unblocked"
  /** Unblocked; a door of ours is on its way to them, through their door or their intro door. */
  | "reconnecting"
  /** Unblocked; they cannot be found by the name on record: their username or pair code. */
  | "needs-pair"
  /** Unblocked; the lookup failed (offline): tried again by the door pass. */
  | "retry-later";

/**
 * An unblock, then the reach it owes (I8: the person is always told what happened to the
 * connection). The unblock is one local transaction; the reach runs after its commit.
 * MUTATION: the reach's outcome discarded — "Unblocked" over a contact that stays silent.
 */
export async function unblockAndReach(
  input: { blockedUserId: string },
  deps: Omit<BlockPersonDeps, "endCallsOnBlock" | "senderKeys">,
): Promise<UnblockResult> {
  const outcome = await unblockPerson(input, deps);
  if (outcome === "not-blocked" || outcome === "unblocked") return outcome;
  if (outcome === "handed-over") return "reconnecting";
  if (!deps.reach) return "needs-pair";
  // The unblock committed: a failure of the reach after it never reports the unblock as failed.
  // It is said by name, and the door pass asks again.
  // MUTATION: rethrown — "Failed to unblock user" over an unblock that stands.
  let reached: ReachOutcome;
  try {
    reached = await deps.reach(input.blockedUserId);
  } catch (err) {
    logger.warn("blocks.unblock_reach_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return "retry-later";
  }
  switch (reached) {
    case "handed-over":
    case "reached":
    case "already-asked":
      return "reconnecting";
    case "moot":
      return "unblocked";
    case "lookup-failed":
      return "retry-later";
    default:
      return "needs-pair";
  }
}

/** Whether this account blocked `peerUserId`, by its `block` record. */
export async function isPersonBlocked(via: Pick<Tx, "get">, peerUserId: string): Promise<boolean> {
  return blockedByRecord(via, peerUserId);
}

/**
 * The block inside a transaction the caller holds (a group ban with the admin's
 * personal block is one transaction). false when they were blocked
 * already: nothing is written. The caller ends the calls with them after the
 * commit when this wrote the block.
 */
export async function blockPersonWithin(
  tx: Tx,
  peer: string,
  deps: Pick<BlockPersonDeps, "records" | "doors" | "selfUserId" | "senderKeys">,
): Promise<boolean> {
  if (peer === deps.selfUserId) throw new DomainError("CANNOT_BLOCK_SELF");
  if (await isPersonBlocked(tx, peer)) return false;
  await deps.records.put("block", peer, { blocked: true }, tx);
  // A rotation's revoke waiting behind its hand-over goes now: the doors it
  // names are already off the record, so `revokeAllHandedTo` below cannot name them, and the
  // hand-over it waited for is moot under a block.
  // MUTATION: not released — the rotated-away doors stay open behind a parked hand-over.
  await deps.doors.releaseDeferredRevoke(tx, peer);
  const contact = await readContact(tx, peer);
  if (contact && contact.doors_to_peer.length > 0) {
    // The relation itself stands (an unblock resumes it), but no door of ours
    // is in their hands any more: the record says so, under the next generation
    // of handed doors (a sibling's copy cannot bring them back), and the epoch
    // pass hands a blocked contact nothing.
    await deps.records.put("contact", peer, await deps.doors.revokeAllHandedTo(tx, contact), tx);
  }
  // No ring key is rotated: a block closes the doors, and a ring needs a door.
  await markSharedPrivateGroupsForRotation(tx, deps.senderKeys, deps.selfUserId, peer, Date.now());
  tx.emit(`blocked_changed:${deps.selfUserId}`);
  tx.emit(`blocked_changed:${peer}`);
  return true;
}

export async function blockPerson(
  input: { blockedUserId: string },
  deps: BlockPersonDeps,
): Promise<{ written: boolean }> {
  const peer = input.blockedUserId;
  const written = await deps.db.runInTransaction(tx => blockPersonWithin(tx, peer, deps));
  if (written) await deps.endCallsOnBlock(deps.selfUserId, peer, "USER");
  return { written };
}

export type UnblockOutcome =
  /** Nothing stood. */
  | "not-blocked"
  /** Unblocked; no relation to resume. */
  | "unblocked"
  /** Unblocked, and a hand-over to them is queued (through their door or their intro door). */
  | "handed-over"
  /** Unblocked, but nothing of theirs is open to us: reach them again by their name or pair code. */
  | "needs-lookup";

export async function unblockPerson(
  input: { blockedUserId: string },
  deps: Omit<BlockPersonDeps, "endCallsOnBlock" | "senderKeys">,
): Promise<UnblockOutcome> {
  const peer = input.blockedUserId;
  // An unblock that hands the person a door takes it from this device's pool: in the account's
  // first seconds an empty pool waits for the first doors on their way (`withFirstDoors`). One
  // that hands none never waits.
  // MUTATION: run bare — an unblock in the first seconds rolls back on the empty pool.
  return deps.doors.withFirstDoors(() =>
    deps.db.runInTransaction(async tx => {
      if (!(await isPersonBlocked(tx, peer))) return "not-blocked" as const;
      await deps.records.put("block", peer, { blocked: false }, tx);
      tx.emit(`blocked_changed:${deps.selfUserId}`);
      tx.emit(`blocked_changed:${peer}`);
      const contact = await readContact(tx, peer);
      if (!contact || contact.state !== "active") return "unblocked" as const;
      const nowMin = Math.floor(deps.now() / 60_000);
      const openFromPeer = contact.doors_from_peer.some(
        d => d.closed_at === undefined && d.expires_min > nowMin,
      );
      // A closed intro door is no way in (DoorKeeper's `askingDoor` hands it out no more).
      const introAlive =
        !!contact.peer_intro &&
        contact.peer_intro.closed_at === undefined &&
        contact.peer_intro.expires_min > nowMin;
      if (!openFromPeer && !introAlive) return "needs-lookup" as const;
      // The scheduler deposits it through their door, or — none open — through
      // their intro door as a handshake whose reply door is the door handed here.
      await deps.doors.queueHandover(tx, peer, contact);
      return "handed-over" as const;
    }),
  );
}
