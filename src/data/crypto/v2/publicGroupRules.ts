/**
 * Who may make which change to a public group's chain.
 *
 * The chain answers whether a link is real, where it sits, and whether two
 * members see the same history (`groupState.ts`). This answers the fourth
 * question: whether its author's role in the state before allowed it. Every
 * reader runs it on every link (`verifyGroupStateChain`), the writer before it
 * signs (`extendGroupState`), and the gateway before it stores
 * (`JudgePublicGroupChange`, serverless/oramahost/groupstateguard.go) — one
 * table, three places, held together by the shared vectors.
 */

import type { GroupMember, GroupStateLinkFields } from "./canonical";

/** The seven changes a public group's link may make to the state before it. */
export type PublicGroupChange =
  "rekey" | "add" | "leave" | "removal" | "role-change" | "hand-over" | "succession";

/** The outside fact a succession needs: that the owner's account vanished. */
export interface PublicGroupRuleContext {
  /**
   * Whether `proof` shows the account `userId` vanished, judged against
   * `accountPublicKey`, the key the chain records for it — always present, so
   * a device that never pinned the owner's key can still judge it. Absent, no
   * succession is accepted.
   */
  vanishProofHolds?: (proof: Uint8Array, userId: string, accountPublicKey: Uint8Array) => boolean;
}

/**
 * Which change `link` makes to the state `prev`, or null when it is none of the
 * seven a public group allows. Pure: the verifier runs it on every link of every
 * read, the writer before it signs, and the gateway's mirror
 * (`JudgeGroupStateLink`) on every link it stores — one table, three places.
 *
 * A link is a snapshot, so its change is its difference from the state before:
 * who it adds, who it drops, whose role it moves. No label says which change it
 * is — a label that could disagree with the difference would be one more way to
 * refuse an honest link — so each class is a pattern of that difference, and
 * exactly one may match.
 *
 * Assumes the author is a member of `prev` and the link's shape holds; the
 * verifier checks both before.
 */
export function judgePublicGroupChange(
  prev: ReadonlyArray<GroupMember>,
  link: GroupStateLinkFields,
  ctx: PublicGroupRuleContext = {},
): PublicGroupChange | null {
  const before = new Map(prev.map(m => [m.userId, m]));
  const after = new Map(link.members.map(m => [m.userId, m]));
  const added = link.members.filter(m => !before.has(m.userId));
  const dropped = prev.filter(m => !after.has(m.userId));
  const moved = link.members.filter(m => {
    const was = before.get(m.userId);
    return was !== undefined && was.role !== m.role;
  });
  const author = before.get(link.authorUserId);
  const owner = prev.find(m => m.role === "OWNER");
  if (!author || !owner) return null;
  const authorManages = author.role === "OWNER" || author.role === "ADMIN";
  const proofless = link.proof === null;

  if (added.length === 0 && dropped.length === 0 && moved.length === 0) {
    // MUTATION: a rekey open to a role move — a member re-signing the head crowns itself.
    return proofless ? "rekey" : null;
  }
  if (added.length > 0) {
    // MUTATION: the manager check dropped — a plain member with a hostile server admits anyone.
    const ok =
      proofless &&
      dropped.length === 0 &&
      moved.length === 0 &&
      authorManages &&
      added.every(m => m.role === "MEMBER");
    return ok ? "add" : null;
  }
  if (moved.length === 0) {
    if (!proofless) return null;
    const droppedIds = new Set(dropped.map(m => m.userId));
    if (droppedIds.has(author.userId)) {
      // MUTATION: the owner's plain leave accepted — a group left with no owner.
      return dropped.length === 1 && author.role !== "OWNER" ? "leave" : null;
    }
    // MUTATION: the owner protection dropped — an admin, or a member, signs the owner out.
    if (droppedIds.has(owner.userId) || !authorManages) return null;
    // An admin is the owner's to remove: two admins could otherwise remove each other.
    if (dropped.some(m => m.role === "ADMIN") && author.role !== "OWNER") return null;
    return "removal";
  }
  if (dropped.length === 0) {
    // MUTATION: a role change open to admins, or able to move a role to or from OWNER.
    const ok =
      proofless &&
      author.role === "OWNER" &&
      moved.every(m => {
        const was = before.get(m.userId)!.role;
        return (was === "MEMBER" && m.role === "ADMIN") || (was === "ADMIN" && m.role === "MEMBER");
      });
    return ok ? "role-change" : null;
  }
  // An owner change: the old owner dropped and exactly one admin crowned.
  if (dropped.length !== 1 || dropped[0].userId !== owner.userId || moved.length !== 1) return null;
  const crowned = moved[0];
  if (before.get(crowned.userId)!.role !== "ADMIN" || crowned.role !== "OWNER") return null;
  if (author.role === "OWNER") return proofless ? "hand-over" : null;
  // SUCCESSION: an admin takes the group of an owner whose account vanished. The
  // admin crowns itself, and only on a proof judged against the key the chain
  // records for the owner — never on the server's word that the owner is gone.
  if (author.role !== "ADMIN" || crowned.userId !== author.userId || link.proof === null) {
    return null;
  }
  // MUTATION: the proof not checked — an admin with a hostile server takes a group whose owner is alive.
  const holds = ctx.vanishProofHolds?.(link.proof, owner.userId, owner.accountPublicKey) ?? false;
  return holds ? "succession" : null;
}
