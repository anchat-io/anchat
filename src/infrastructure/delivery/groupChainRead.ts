/**
 * A private group's membership as the delivery plane reads it:
 * the ports the composition root hands C2 (`GroupMembershipSource`) and C3's carrier
 * (`chainFor`, a `ChainVerdict`), all from what the group LOG's applier wrote on this device —
 * its head link (`group_logs`), its membership history (`group_log_membership`) and the
 * projection (`conversation_participants`). The server is never asked: a read that fetched
 * would hold the deposit's transaction across a round trip.
 *
 * ONE ANSWER FOR A GROUP AND ITS ROOMS. A room has no log of its own: every read resolves a room
 * to its parent first, in the same transaction; the sender key stays keyed on the room, only the
 * authorisation it binds to is the group's.
 *
 * WHAT A SENDER KEY IS BOUND TO. The verdict's `head` is the MEMBERSHIP hash in force at
 * the tail (`H("anchat-glog-members-v1" ‖ log_id ‖ sorted (account_id, I_acct) of ACCEPTED
 * members)`), never the full state hash: a rename does not void every key, a departure or an
 * admission does. `hashes` / `membersAt` are the membership history this device holds, one row
 * per change, so `acceptDistribution`'s rule (a key bound to an earlier membership is taken while
 * its sender is a member in every membership since) is read against the log's own history. A log
 * has no forks: there are never siblings. A membership hash RECURS (a member removed and invited
 * back is the same set again), so the verdict carries the rev each membership is in force from
 * and the tail (`log`), and a key names the rev it was bound at.
 *
 * "EMPTY" IS NOT "ABSENT": no head is `{ kind: "empty" }` for the key path, where the verdict
 * names why a key is not accepted, and `null` for the membership port, where "no group held
 * under this id" is its own fact (`GROUP_UNKNOWN`).
 */

import type { Tx } from "@/infrastructure/db";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import type { GroupMemberV4 } from "@/data/crypto/v2/groupStateV4";
import { FREEZING_STATUSES, type GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { logOwnerOf } from "@/infrastructure/grouplog/head";
import { followUpReach, type LogJoinFloor } from "@/infrastructure/grouplog/glogBindings";
import { privateJoinFloor } from "@/data/repositories/groupJoinFloor";
import type { GroupMembershipSource } from "./interfaces";

type LogReads = Pick<
  GroupLogStore,
  "load" | "membershipSince" | "membershipHashAt" | "highestHeldReceiptRev"
>;

interface ChainReadDeps {
  store: LogReads;
}

const memberOf = (m: GroupMemberV4) => ({
  userId: m.userId,
  accountPublicKey: m.accountPublicKey,
  // The head link says who has accepted and in what role: a verdict built from it carries
  // both, so the key recipients are read from `status`, never "everyone".
  status: m.status,
  role: m.role,
});

/**
 * The log as the sender-key gate reads it (`acceptDistribution`, the body sealer): the
 * membership hash in force, the history of membership hashes this device holds, and the
 * members at each. `membersAt` is what refuses a removed member's key bound to an earlier
 * membership.
 */
export async function privateChainVerdict(
  deps: ChainReadDeps,
  conversationId: string,
  tx: Tx,
): Promise<ChainVerdict> {
  const owner = await logOwnerOf(tx, conversationId);
  const s = await deps.store.load(owner, tx);
  if (!s?.head || s.tailRev === null || s.state !== "live") return { kind: "empty" };
  const history = await deps.store.membershipSince(owner, 0, tx);
  const current = await deps.store.membershipHashAt(owner, s.tailRev, tx);
  if (!current || history.length === 0) return { kind: "empty" };
  const keyOf = new Map(s.head.link.members.map(m => [m.userId, m.accountPublicKey]));
  return {
    kind: "verified",
    head: current,
    hashes: history.map(h => h.hash),
    members: s.head.link.members.map(memberOf),
    membersAt: history.map(h =>
      h.members.map(userId => ({
        userId,
        // Only `userId` is read of an earlier membership; the key is the head's when it lists the
        // account, else none (a member who left keeps no key here).
        accountPublicKey: keyOf.get(userId) ?? new Uint8Array(0),
      })),
    ),
    headAuthorUserId: s.head.link.authorUserId,
    // The rev each membership is in force from, and the tail: a membership hash recurs, so a
    // key names the rev it was bound at and is judged against THAT membership.
    log: { revs: history.map(h => h.rev), headRev: s.tailRev },
  };
}

/**
 * No state of the group was read on this device yet: no log row for the
 * conversation (a room resolved to its group), or a LIVE row with no head (started from an
 * invitation or a sibling's secret, nothing anchored yet). A row that is not live (left, erased,
 * frozen) has been read and is not this: what it refuses stays refused.
 */
export async function privateNoStateYet(
  deps: { store: Pick<GroupLogStore, "load"> },
  conversationId: string,
  tx: Tx,
): Promise<boolean> {
  const s = await deps.store.load(await logOwnerOf(tx, conversationId), tx);
  if (!s) return true;
  return s.state === "live" && s.head === null;
}

/** C2's `GroupMembershipSource` over the log: the head, the projection, the receipts. */
export function makeGroupMembershipSource(deps: ChainReadDeps): GroupMembershipSource {
  return {
    async head(conversationId, tx) {
      const owner = await logOwnerOf(tx, conversationId);
      const s = await deps.store.load(owner, tx);
      if (!s?.head) return null;
      return {
        members: s.head.link.members.map(m => ({
          userId: m.userId,
          role: m.role,
          accepted: m.status === "ACCEPTED",
          joinedAtSeq: m.joinedAtSeq,
        })),
      };
    },

    async removedAtMs(conversationId, userId, tx) {
      // The projection marks an ACCEPTED member who left with the time of the link that took it
      // out (`projection.ts`: `left_at = head.createdAt`); a re-admission clears it.
      const owner = await logOwnerOf(tx, conversationId);
      const row = await tx.get<{ left_at: string | null; acceptance_status: string }>(
        `SELECT left_at, acceptance_status FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ?`,
        [owner, userId],
      );
      if (!row?.left_at) return null;
      const at = Date.parse(row.left_at);
      return Number.isFinite(at) ? at : null;
    },

    async position(conversationId, tx) {
      const s = await deps.store.load(await logOwnerOf(tx, conversationId), tx);
      if (!s?.head || s.state !== "live" || s.tailRev === null || !s.tailHash) return null;
      return { rev: s.tailRev, entryHash: s.tailHash };
    },

    async followUpReach(conversationId, messageRev, tx) {
      const owner = await logOwnerOf(tx, conversationId);
      const s = await deps.store.load(owner, tx);
      if (!s?.head) return { kind: "unknown" };
      const acceptedNow = new Set(
        s.head.link.members.filter(m => m.status === "ACCEPTED").map(m => m.userId),
      );
      // The membership in force at the seal: the newest change at or below it. History that
      // starts above it (an anchor after the message) holds none.
      const history = await deps.store.membershipSince(owner, messageRev, tx);
      const atSeal = history.length > 0 && history[0].rev <= messageRev ? history[0] : null;
      const floors = new Map<string, LogJoinFloor>();
      for (const user of acceptedNow) floors.set(user, await privateJoinFloor(tx, owner, user));
      return followUpReach({
        acceptedNow,
        acceptedAtSeal: atSeal ? new Set(atSeal.members) : null,
        floorOf: user => floors.get(user) ?? { kind: "unknown" },
        messageRev,
      });
    },

    async behindOnDepartures(conversationId, tx) {
      const owner = await logOwnerOf(tx, conversationId);
      const s = await deps.store.load(owner, tx);
      // A log this device no longer follows, or one frozen (equivocated, withheld, forged), never
      // moves again: "behind" there would hold every message of the group until it expired.
      // MUTATION: the freeze unread — a withheld read parks the group's messages for good.
      if (!s || s.state !== "live" || (s.status !== null && FREEZING_STATUSES.has(s.status))) {
        return false;
      }
      // MUTATION: the awaiting mode alone (`knownBehind`) — a member left out of a rekey reads
      //   nothing of its group until an admin comes online.
      if (s.mode === "awaiting" && s.unreadDepartureMs !== null) return true;
      const top = await deps.store.highestHeldReceiptRev(owner, tx);
      return top !== null && (s.tailRev === null || top > s.tailRev);
    },

    async knownBehind(conversationId, tx) {
      // Behind, provably: this device holds a receipt (a notice, an invitation) for an entry it
      // has not applied yet, or it holds no readable base of the log at all.
      const owner = await logOwnerOf(tx, conversationId);
      const s = await deps.store.load(owner, tx);
      // No state of the group read on this device yet (`privateNoStateYet`): a group this device
      // is about to follow. The account's other device made it while this one read nothing, and
      // its `group.secret` is followed by a network read AFTER the page that carried it — the
      // group's messages behind it in the same backlog are opened first. They wait for the log
      // (woken when its head moves); refused, they were lost for good on this device. A log this
      // device read and that ended (left, erased, deleted) keeps its row, and refuses as before.
      // MUTATION: no log read yet answered "not behind" — every message of a group made while this
      //   device was away is refused `GROUP_UNKNOWN` and never shown.
      if (!s) return true;
      if (s.state !== "live") return false;
      if (s.head === null) return true;
      if (s.mode === "awaiting") return true;
      const top = await deps.store.highestHeldReceiptRev(owner, tx);
      return top !== null && (s.tailRev === null || top > s.tailRev);
    },
  };
}

/**
 * What the group's safety indicator draws from a private group's log: the head link's hash and
 * how many ACCEPTED members it lists (an invitee is not a member yet). Null when no head is
 * held. Read from this device alone, never the server.
 */
export async function privateGroupStateView(
  deps: { store: Pick<GroupLogStore, "load"> },
  conversationId: string,
  tx: Tx,
): Promise<{ head: Uint8Array; memberCount: number } | null> {
  const s = await deps.store.load(await logOwnerOf(tx, conversationId), tx);
  if (!s?.head) return null;
  return {
    head: s.head.hash,
    memberCount: s.head.link.members.filter(m => m.status === "ACCEPTED").length,
  };
}
