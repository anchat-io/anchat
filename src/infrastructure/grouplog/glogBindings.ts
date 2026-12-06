/**
 * What the message keys read from a private group's LOG: the
 * membership hash a sender key is bound to, with its history, and the join floor as a log
 * position. The sender-key modules (`senderKey.ts`, `senderKeyDistribution.ts`, `groupJoinFloor.ts`,
 * `readdressOwed.ts`) read a v4 chain today; at the cut-over they read these instead.
 *
 * - A sender key is bound to `membership_hash`, not to the full state hash, so a
 *   rename does not void every key. A key bound at an earlier rev is accepted while its
 *   sender is ACCEPTED in every membership in force from that rev on (`acceptDistribution`'s
 *   rule, `senderKeyDistribution.ts`, read against the per-rev history).
 * - A message's position is the head it was sealed at, `(rev, entry_hash)`; a member's floor
 *   is the rev of the entry that invited it. A message is owed to J (the bounded
 *   re-address) when J is ACCEPTED now, was not ACCEPTED at the message's head, the message
 *   is at or above J's floor, and it is not already queued for J.
 */

import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import type { Tx } from "@/infrastructure/db";
import type { GroupLogStore } from "./GroupLogStore";

/** The binding a sender key minted now carries: the tail's rev and the membership hash in force. */
export async function senderKeyBinding(
  store: GroupLogStore,
  conversationId: string,
  tx: Tx,
): Promise<{ rev: number; membershipHash: Uint8Array } | null> {
  const s = await store.load(conversationId, tx);
  if (!s || s.tailRev === null) return null;
  const h = await store.membershipHashAt(conversationId, s.tailRev, tx);
  return h ? { rev: s.tailRev, membershipHash: h } : null;
}

export type BoundKeyVerdict =
  | "accepted"
  /** The hash named is not the membership in force at the rev it names. */
  | "GROUP_SENDER_KEY_BINDING"
  /** The sender left (or was removed) at some membership since. */
  | "GROUP_SENDER_NOT_MEMBER"
  /** This device holds no history from that rev (an anchor reader below its base). */
  | "GROUP_SENDER_KEY_UNJUDGED";

/** A key bound at `boundRev` to `boundHash`, from `sender`, judged against the history. */
export async function judgeBoundSenderKey(
  store: GroupLogStore,
  conversationId: string,
  bound: { rev: number; membershipHash: Uint8Array },
  sender: string,
  tx: Tx,
): Promise<BoundKeyVerdict> {
  const history = await store.membershipSince(conversationId, bound.rev, tx);
  if (history.length === 0 || history[0].rev > bound.rev) return "GROUP_SENDER_KEY_UNJUDGED";
  if (!constantTimeEqual(history[0].hash, bound.membershipHash)) return "GROUP_SENDER_KEY_BINDING";
  for (const h of history) if (!h.members.includes(sender)) return "GROUP_SENDER_NOT_MEMBER";
  return "accepted";
}

export type LogJoinFloor =
  | { kind: "at"; rev: number }
  | { kind: "none" }
  /** Invited at or before `rev`: a bound this device holds, never the floor itself. */
  | { kind: "atMost"; rev: number }
  | { kind: "unknown" };

/** A member's floor is the rev of the entry that invited it; the creator has none. */
export async function logJoinFloor(
  store: GroupLogStore,
  conversationId: string,
  userId: string,
  tx: Tx,
): Promise<LogJoinFloor> {
  const s = await store.load(conversationId, tx);
  const owner = s?.head?.link.members.find(m => m.role === "OWNER");
  const p = await store.peer(conversationId, userId, tx);
  if (p?.inviteRev !== null && p?.inviteRev !== undefined) return { kind: "at", rev: p.inviteRev };
  if (owner?.userId === userId && s?.head?.link.members.length) return { kind: "none" };
  if (p?.inviteRevAtMost !== null && p?.inviteRevAtMost !== undefined) {
    return { kind: "atMost", rev: p.inviteRevAtMost };
  }
  return { kind: "unknown" };
}

/** A deposit below the receiver's floor is dropped as `GROUP_BELOW_FLOOR`. */
export function belowLogFloor(messageRev: number, floor: LogJoinFloor): boolean {
  return floor.kind === "at" && messageRev < floor.rev;
}

/** Re-address, bounded: only messages sealed between J's invite and J's accept are owed. */
export function owedToJoiner(input: {
  acceptedNow: boolean;
  acceptedAtSeal: boolean;
  messageRev: number;
  floor: LogJoinFloor;
  alreadyQueued: boolean;
}): boolean {
  if (!input.acceptedNow || input.acceptedAtSeal || input.alreadyQueued) return false;
  // A bound proves the message is at or above the floor when the message is at or above it.
  // MUTATION: only an exact floor read — a co-invitee is owed nothing on a device that anchored
  //   on their shared invitation.
  if (input.floor.kind !== "at" && input.floor.kind !== "atMost") return false;
  return input.messageRev >= input.floor.rev;
}

/**
 * Who may be sent something about a message sealed at `messageRev` (an edit carries the whole
 * new text): the members who could have been sent the original, and no one invited after it.
 * A member ACCEPTED now is reached when it was ACCEPTED at the seal (it was a recipient), when
 * its floor is at or below the seal (invited then, accepted since: exactly whom the bounded
 * re-address serves), or when it has no floor (the creator). A floor this device does not hold
 * proves nothing, so such a member is reached only on the membership at the seal; a floor above
 * the seal (removed and invited again since) excludes it whatever the seal says.
 *
 * The membership history is the proof: a device that holds none at the seal (it anchored after
 * the message) answers `unknown`, and the caller sends nothing at all rather than a guessed
 * subset (two texts of one message among the members).
 */
export function followUpReach(input: {
  acceptedNow: ReadonlySet<string>;
  /** ACCEPTED in the membership in force at `messageRev`; null: this device holds none. */
  acceptedAtSeal: ReadonlySet<string> | null;
  floorOf: (userId: string) => LogJoinFloor;
  messageRev: number;
}): { kind: "reach"; users: Set<string> } | { kind: "unknown" } {
  if (input.acceptedAtSeal === null) return { kind: "unknown" };
  const users = new Set<string>();
  for (const user of input.acceptedNow) {
    const floor = input.floorOf(user);
    // Invited (again) after the message: a member removed since the seal and asked back in holds
    // nothing of before its new invite (its copy of the group was erased with the removal), so
    // its membership at the seal proves nothing. A known floor above the seal wins.
    // MUTATION: the seal's membership first — a member removed and re-invited after the message
    //   reads the edit's whole text.
    if (floor.kind === "at" && floor.rev > input.messageRev) continue;
    // MUTATION: the seal's membership unread — a member whose floor this device does not hold
    //   is left out of an edit of a message it was sent.
    if (input.acceptedAtSeal.has(user)) {
      users.add(user);
      continue;
    }
    // MUTATION: the floor branch dropped — a member invited before the message and accepted
    //   after it (sent the original by the re-address) never reads its edit.
    if (
      floor.kind === "none" ||
      ((floor.kind === "at" || floor.kind === "atMost") && floor.rev <= input.messageRev)
    ) {
      users.add(user);
    }
  }
  return { kind: "reach", users };
}
