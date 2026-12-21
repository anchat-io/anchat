/**
 * The group's state chain — who is in the group, attested by the members
 * themselves rather than by the gateway.
 *
 * WHY THIS EXISTS AT ALL
 *
 * The protocol states the gap plainly: with membership sourced from the gateway's
 * event log, a gateway can inject a member it controls, and every honest
 * member will dutifully distribute the next sender-key rotation to the
 * attacker's device — with no safety number anywhere changing. Pairwise
 * verification cannot see it, because nothing about any PAIR is wrong.
 *
 * It is also why deferring MLS is defensible. TreeKEM would provide group
 * membership integrity; this chain is the interim control that stands in for
 * it, and the protocol marks it mandatory rather than optional for exactly that
 * reason. It is honestly weaker: it raises an unsanctioned add from SILENT to
 * VISIBLE AND REJECTABLE, and does not claim TreeKEM's guarantees.
 *
 * THREE QUESTIONS, ONE STRUCTURE
 *
 *   Is this link real?      — a member's `I_acct` signed it (the account key).
 *   Where does it sit?      — it names the hash of the link it extends.
 *   Am I behind, or lied to? — an ancestor is behind; a fork is a lie.
 *
 * The third is the one a counter cannot answer honestly. Order supplied by the
 * gateway would let it dress a disagreement up as a version skew; order that
 * comes from a hash under a member's signature cannot be rewritten by anyone
 * who lacks that member's key.
 *
 * SCOPE. This is the group-state-hash commitment — the structure, its
 * signature, and the checks. Binding it into sender-key distribution, and
 * REJECTING a distribution that references an unverifiable state, is
 * `senderKeyDistribution.ts`'s.
 */

import { concat, constantTimeEqual, stringToBytes } from "@/data/crypto/utils/encoding";
import {
  canonicalGroupStateLink,
  PUBLIC_GROUP_ROLES,
  type ChainMember,
  type GroupStateLinkFields,
} from "./canonical";
import {
  signWithAccountIdentity,
  verifyAccountIdentitySignature,
  type AccountIdentityKeyPair,
} from "./accountIdentity";
import { sha256 } from "@/data/crypto/core";
import { judgePublicGroupChange, type PublicGroupRuleContext } from "./publicGroupRules";

export {
  judgePublicGroupChange,
  type PublicGroupChange,
  type PublicGroupRuleContext,
} from "./publicGroupRules";

/** v5: the hashed link bytes carry every member's role and the succession proof. */
const LABEL_GROUP_STATE_HASH = "anchat-group-state-hash-v5";

/** The genesis link extends nothing. */
export const GENESIS_PREV_HASH = new Uint8Array(32);

/**
 * The change topic for one group's state chain.
 *
 * Lives here, in the pure layer, rather than beside the hook that reads it: the
 * sync apply handler publishes on it and a hook subscribes, and infrastructure
 * must not import from presentation. It is also the difference between a
 * constant and a React Native module graph — the handler's tests parse this
 * file and cannot parse a hook.
 */
export function groupStateTopic(conversationId: string): string {
  return `group_state_changed:${conversationId}`;
}

export interface SignedGroupStateLink extends GroupStateLinkFields {
  /** `I_acct` of `authorUserId`, over the canonical link bytes. */
  authorSig: Uint8Array;
}

/**
 * The group state hash — the value surfaced as the group's safety indicator.
 *
 * Covers the link's own bytes, which already include the hash of the link
 * before it. So this one value commits to the WHOLE history: an attacker who
 * wants a different past has to produce a different present.
 */
export function groupStateHash(link: GroupStateLinkFields): Uint8Array {
  return sha256(concat(stringToBytes(LABEL_GROUP_STATE_HASH), canonicalGroupStateLink(link)));
}

/**
 * Sign one link of the chain.
 *
 * Nothing is signed that a reader refuses by its shape alone: one owner, known
 * roles, no member twice, and a genesis that names its author alone, as the
 * owner. Which change a later link may make is judged against the state before
 * (`judgePublicGroupChange`), which the caller holds and runs before signing
 * (`extendGroupState`): a single link cannot answer it, and a departure's author
 * is deliberately absent from the state it records.
 */
export function signGroupStateLink(
  fields: GroupStateLinkFields,
  accountIdentity: AccountIdentityKeyPair,
): SignedGroupStateLink {
  if (!Number.isInteger(fields.seq) || fields.seq < 0) {
    throw new Error("signGroupStateLink: seq must be a non-negative integer");
  }
  if (fields.prevStateHash.length !== 32) {
    throw new Error("signGroupStateLink: prevStateHash must be 32 bytes");
  }
  const shape = groupStateLinkShape(fields);
  if (!shape.ok) throw new Error(`signGroupStateLink: ${shape.reason}`);
  return {
    ...fields,
    authorSig: signWithAccountIdentity(canonicalGroupStateLink(fields), accountIdentity),
  };
}

type ShapeReason =
  "genesis-author-not-a-member" | "genesis-not-owner-alone" | "duplicate-member" | "owner-count";

type LinkVerdict = { ok: true } | { ok: false; reason: "bad-signature" | ShapeReason };

/**
 * What a link must be regardless of who signed it — checked on every read,
 * including links whose signature this device already verified.
 */
function groupStateLinkShape(
  link: GroupStateLinkFields,
): { ok: true } | { ok: false; reason: ShapeReason } {
  // A member appearing twice would let one identity be counted as two, and two
  // members building the set from the same history would disagree on its size.
  const ids = new Set(link.members.map(m => m.userId));
  if (ids.size !== link.members.length) return { ok: false, reason: "duplicate-member" };
  // ONE OWNER IN EVERY STATE. Owner-only acts (a role change, a hand-over, the
  // removal of an admin) are judged against "the" owner of the state before; two
  // would let either act alone, none would leave nobody able to.
  if (link.members.some(m => !PUBLIC_GROUP_ROLES.has(m.role))) {
    return { ok: false, reason: "owner-count" };
  }
  if (link.members.filter(m => m.role === "OWNER").length !== 1) {
    return { ok: false, reason: "owner-count" };
  }
  if (link.seq === 0) {
    if (!link.members.some(m => m.userId === link.authorUserId)) {
      return { ok: false, reason: "genesis-author-not-a-member" };
    }
    // THE GENESIS NAMES ITS AUTHOR ALONE, AS THE OWNER — what `createGroup`
    // signs. A genesis listing others would admit them on nobody's authority,
    // and one written by a member on an empty chain would crown them.
    if (link.members.length !== 1 || link.members[0].role !== "OWNER" || link.proof !== null) {
      return { ok: false, reason: "genesis-not-owner-alone" };
    }
  }
  return { ok: true };
}

/**
 * Verify a link against the account key of the member who signed it.
 *
 * The caller supplies that key because obtaining it is the caller's problem
 * and a security-relevant one: it must be the key the user VERIFIED,
 * not whatever the gateway most recently served. Taking a user id here and
 * resolving it internally would hide that choice inside a function whose
 * signature promises nothing about it.
 */
export function verifyGroupStateLink(
  link: SignedGroupStateLink,
  authorAccountPublicKey: Uint8Array,
): LinkVerdict {
  const shape = groupStateLinkShape(link);
  if (!shape.ok) return shape;
  if (
    !verifyAccountIdentitySignature(
      canonicalGroupStateLink(link),
      link.authorSig,
      authorAccountPublicKey,
    )
  ) {
    return { ok: false, reason: "bad-signature" };
  }
  return { ok: true };
}

type ChainRelation =
  /** Same head. Both parties are looking at the same group. */
  | { kind: "same" }
  /** `candidate` continues the chain `head` is on — the holder of `head` is behind. */
  | { kind: "extends"; by: number }
  /** `candidate` is older than `head` — the OTHER party is behind. */
  | { kind: "behind"; by: number }
  /**
   * Two links claim the same position with different content, or the chain
   * does not join. Somebody has been shown a group that nobody else signed.
   */
  | { kind: "forked" };

/**
 * How a chain someone else holds relates to the one we hold.
 *
 * `ours` and `theirs` are each a chain in order from genesis, already verified
 * link by link — this answers only how the two histories relate, and a caller
 * that skips the signature checks first learns nothing from the answer.
 *
 * THE DISTINCTION THIS EXISTS TO MAKE. A mismatch has two completely different
 * meanings and the user must be told which: one of you being a few seconds
 * behind is ordinary, and being shown a group the other has never seen is an
 * attack. A shared prefix means behind. A divergent prefix means forked, and
 * no amount of waiting resolves it.
 */
export function compareChains(
  ours: ReadonlyArray<Uint8Array>,
  theirs: ReadonlyArray<Uint8Array>,
): ChainRelation {
  const shared = Math.min(ours.length, theirs.length);
  for (let i = 0; i < shared; i++) {
    if (!constantTimeEqual(ours[i], theirs[i])) return { kind: "forked" };
  }
  if (ours.length === theirs.length) return { kind: "same" };
  return ours.length < theirs.length
    ? { kind: "extends", by: theirs.length - ours.length }
    : { kind: "behind", by: ours.length - theirs.length };
}

export type ChainVerdict =
  /** Every link verified, back to genesis. `head` is what the group agrees on. */
  | {
      kind: "verified";
      head: Uint8Array;
      hashes: Uint8Array[];
      /** A public group's carry their role; a private group's log keeps its own. */
      members: ReadonlyArray<ChainMember>;
      /** Membership at each link, index-aligned with `hashes`. */
      membersAt: ReadonlyArray<ReadonlyArray<ChainMember>>;
      /**
       * Who signed the head link. A same-membership head is an account telling
       * the group its devices changed, and that account's
       * roster is the one to re-read before handing anyone a key for it.
       */
      headAuthorUserId: string;
      /**
       * Links this device holds as VALID siblings: signed, judged valid extensions, kept off the
       * chosen chain by the fork rule. `forkIndex` is the index in `hashes` of the
       * chosen link the sibling's lineage leaves the chain at. Only `acceptDistribution` reads
       * them, to take a key bound to a lost fork branch (see there); absent = none held.
       */
      siblings?: ReadonlyArray<{
        hash: Uint8Array;
        members: ReadonlyArray<ChainMember & { status?: string }>;
        forkIndex: number;
      }>;
      /**
       * A private group's LOG positions: `revs[i]` is the rev from which
       * `hashes[i]` (a MEMBERSHIP hash) is in force, and `headRev` the tail rev this device
       * applied. A membership hash RECURS (a member removed and invited back is the same set
       * again), so a hash alone does not say which of its occurrences a key was bound at; the
       * rev does. Absent for a chain of links, whose hashes are unique.
       */
      log?: { revs: ReadonlyArray<number>; headRev: number };
    }
  /** No genesis link has been written for this group yet. */
  | { kind: "empty" }
  /**
   * A link signed for another group, at the position `atSeq` it was read at.
   * The group it names is not carried, so it reaches no log.
   */
  | { kind: "wrong-group"; atSeq: number }
  /** A link does not extend the one before it — the chain the gateway served is not a chain. */
  | { kind: "broken"; atSeq: number }
  /** A link's signature does not verify against the account key its author published. */
  | { kind: "bad-signature"; atSeq: number }
  /**
   * A link whose content no honest signer produces — a genesis author outside
   * the membership it records, or a member listed twice. Named apart from a
   * bad signature: the two are different findings, and one checked on every
   * read (a stored link) says nothing about any signature.
   */
  | {
      kind: "malformed";
      atSeq: number;
      reason: ShapeReason;
    }
  /**
   * The link was signed by someone who was not a member BEFORE it. A member
   * the gateway inserted signing itself in is exactly this.
   */
  | { kind: "author-not-yet-a-member"; atSeq: number; authorUserId: string }
  /**
   * The author was a member, but the change is not one their role in the state
   * before may make (`judgePublicGroupChange`): a plain member adding someone or
   * dropping someone else, an admin removing an admin, anyone but the owner
   * moving a role, an owner change without the owner's signature or a proof.
   */
  | { kind: "change-not-allowed"; atSeq: number; authorUserId: string }
  /**
   * The chain records an account key for someone that differs from the key
   * this device has for them — the author of a link, or this account itself.
   * Two views of one identity: a substitution somewhere, never adopted.
   */
  | { kind: "key-mismatch"; atSeq: number; userId: string }
  /**
   * The gateway served a link that differs from the one this device holds at
   * the same position — two histories for one group, which this chain exists to
   * make visible. Neither is adopted: nothing is signed or sealed on this chain
   * while it stands.
   */
  | { kind: "forked"; atSeq: number }
  /**
   * A link that does not parse — the role-less shape of an older build, a blob
   * that is not one, a suite this build does not know. Nothing past it can be
   * judged, and nothing is ever signed or stored on it; named apart so one bad
   * group is a verdict, never an error that stops a pass over many.
   */
  | { kind: "unreadable"; atSeq: number; reason: string };

/**
 * Verify a whole chain, in order, from genesis.
 *
 * THE WHOLE CHAIN, because a head on its own is a value with nothing behind it.
 * Verifying it means verifying that each link is a signed extension of the one
 * before, back to a genesis that extends nothing. Checking only the head would
 * leave the history to the gateway — which is the trust this section exists to
 * remove.
 *
 * THE CHAIN CARRIES ITS OWN KEYS. Every link records each
 * member with their account key, and its author must be a member of the state
 * before it — so link N is checked against the author's key AS LINK N-1
 * RECORDS IT, signed in by a member already checked; genesis against the key it
 * records for its own author. This is how a member is authenticated in MLS:
 * against the credential the group state holds, not a lookup at the time of
 * reading. It is what lets a chain be checked after one of its authors has
 * vanished — whose key no server serves any more, and whose links a device that
 * never stored the chain could otherwise never read again.
 *
 * A MEMBER'S KEY NEVER CHANGES IN THE CHAIN: once recorded, a user id appears
 * under that key in every later link, however long they were away; otherwise
 * the link is refused (key continuity — its author could sign in that member's
 * name from then on).
 *
 * `accountKeyFor` is the CROSS-CHECK: the key this device has for someone
 * (pinned), or null when it has none. Where it has one, the chain must
 * record the same for every member it lists, and — through `self` — for this
 * account; a difference is `key-mismatch`, not a quiet preference for either.
 * Checked on every read, the stored prefix included, so a key verified after
 * the chain was stored is held against it. Where it has none, the chain's own
 * record stands, which is no weaker than what the device would otherwise have
 * done: fetched the key from the gateway.
 *
 * EVERY LINK NAMES THE GROUP BEING READ. `conversationId` is the group the
 * caller asked this chain under, never one read back from the links. A link
 * signed for another group is refused, the stored ones included: it is not
 * this group's history.
 *
 * FAIL AT THE FIRST PROBLEM. A chain is only as good as its weakest link, and
 * continuing past a broken one to report "mostly fine" would describe a
 * history that does not exist.
 */
export function verifyGroupStateChain(
  conversationId: string,
  links: ReadonlyArray<SignedGroupStateLink>,
  accountKeyFor: (userId: string) => Uint8Array | null,
  opts: {
    signaturesVerified?: number;
    /** This account: listed in a link under any other key, the chain is refused. */
    self?: { userId: string; accountPublicKey: Uint8Array };
  } & PublicGroupRuleContext = {},
): ChainVerdict {
  if (conversationId === "") {
    throw new Error("verifyGroupStateChain: the group being read is required");
  }
  if (links.length === 0) return { kind: "empty" };
  // SIGNATURES ARE CHECKED ONCE, WHEN A LINK ARRIVES — not on every read.
  //
  // `signaturesVerified` is how many links at the start of `links` this device
  // has already checked the signatures of: the links it stored, which it
  // stores only after the whole chain they came in verified (`refreshGroupState`
  // → `appendNew`), or signed itself (a genesis). Re-checking them on every read
  // bought nothing — whoever can rewrite the stored chain can rewrite the keys
  // it is checked against, in the same database — and cost a strict Ed25519
  // verify per link per read in pure JS: 13 links took ~0.4 s on a phone in
  // the foreground and ~3 s in the iOS background, on every send, reconcile and
  // key hand-over, with the JS thread blocked under it (a 40 ms server answer read 8 s late).
  //
  // Everything else is still checked for EVERY link, because it is what the
  // verdict is made of: position, linkage, authorisation by the state before,
  // the change the author's role allows, the link's shape, and its hash. Only
  // the signature and the author's key are taken as already established.
  const signaturesVerified = opts.signaturesVerified ?? 0;
  if (
    !Number.isInteger(signaturesVerified) ||
    signaturesVerified < 0 ||
    signaturesVerified > links.length
  ) {
    throw new Error("verifyGroupStateChain: signaturesVerified must be 0..links.length");
  }

  const hashes: Uint8Array[] = [];
  let expectedPrev: Uint8Array = GENESIS_PREV_HASH;
  // The key each member was first recorded with.
  const firstKey = new Map<string, Uint8Array>();

  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    // THE GROUP BEFORE ANYTHING ELSE, for every link, a stored one included: a
    // link signed for another group is not this group's, whatever else holds.
    // MUTATION: the comparison removed — another group's chain reads as this one's.
    if (link.conversationId !== conversationId) return { kind: "wrong-group", atSeq: i };
    // Then position and linkage, before the signature. A link that sits
    // somewhere else in the chain carries a perfectly valid signature — it was
    // genuinely signed, just for a different place — so checking the signature
    // first would invite a caller to stop at "signature ok".
    if (link.seq !== i || !constantTimeEqual(link.prevStateHash, expectedPrev)) {
      return { kind: "broken", atSeq: i };
    }
    // AUTHORISED BY THE STATE BEFORE, NOT THE ONE AFTER.
    //
    // `verifyGroupStateLink` only checks the author is in the membership the
    // link RECORDS, which a newcomer trivially satisfies by adding themselves.
    // That is not a theoretical gap: a member the gateway inserted into
    // `conversation_participants` passes the server's participant check, so it
    // may publish — and would then be attested by its own signature. Requiring
    // membership in the PREVIOUS link is what makes the chain unforgeable from
    // outside it: an inserted account appears nowhere in the history it claims
    // to extend.
    //
    // Genesis is exempt because it extends nothing; a group's first membership
    // is asserted rather than derived, and the account key that signed it is
    // what every later link is judged against.
    if (i > 0) {
      const before = new Set(links[i - 1].members.map(m => m.userId));
      if (!before.has(link.authorUserId)) {
        return {
          kind: "author-not-yet-a-member",
          atSeq: link.seq,
          authorUserId: link.authorUserId,
        };
      }
    }
    // The shape is what the link IS, checked for every link — a stored one
    // included — and never folded into the signature's verdict.
    const shape = groupStateLinkShape(link);
    if (!shape.ok) {
      return {
        kind: "malformed",
        atSeq: link.seq,
        reason: shape.reason,
      };
    }
    // WHO MAY MAKE THIS CHANGE, judged on the roles of the state before — for a
    // stored link too: like the shape, it is what the verdict is made of, and a
    // rule this build adds holds against links stored before it.
    // MUTATION: skipped for links counted in `signaturesVerified` — a stored link
    // breaking a rule is read as verified.
    if (i > 0 && judgePublicGroupChange(links[i - 1].members, link, opts) === null) {
      return { kind: "change-not-allowed", atSeq: link.seq, authorUserId: link.authorUserId };
    }
    // ONE KEY PER MEMBER, ACROSS THE WHOLE CHAIN, ON EVERY READ
    // (3111). Recorded keys are what links are checked against, so:
    //  - a member keeps the key they were first recorded with, in every later
    //    link — a relisting, or a re-add after a departure, under another key
    //    would let its author sign in that member's name and lock them out (in
    //    v2 an account key is derived from the seed and never changes for a
    //    user id, so no honest chain does otherwise);
    //  - every member is compared with the key this device holds for them, and
    //    this account with its own — the stored prefix included: equality only,
    //    no signature, so a key verified AFTER the chain was stored (a safety
    //    number) is held against it too.
    // Refused at the link that disagrees, naming the member.
    for (const m of link.members) {
      const first = firstKey.get(m.userId);
      if (first && !constantTimeEqual(first, m.accountPublicKey)) {
        return { kind: "key-mismatch", atSeq: link.seq, userId: m.userId };
      }
      const held =
        opts.self && m.userId === opts.self.userId
          ? opts.self.accountPublicKey
          : accountKeyFor(m.userId);
      if (held && !constantTimeEqual(held, m.accountPublicKey)) {
        return { kind: "key-mismatch", atSeq: link.seq, userId: m.userId };
      }
      if (!first) firstKey.set(m.userId, m.accountPublicKey);
    }
    if (i >= signaturesVerified) {
      // The author's key as the chain records it: in the state this link
      // extends, or — for genesis — in its own membership (both checked above
      // to name the author, and their keys to agree).
      const recordedIn = i > 0 ? links[i - 1] : link;
      const recorded = recordedIn.members.find(m => m.userId === link.authorUserId);
      if (!recorded) {
        return {
          kind: "author-not-yet-a-member",
          atSeq: link.seq,
          authorUserId: link.authorUserId,
        };
      }
      if (!verifyGroupStateLink(link, recorded.accountPublicKey).ok) {
        return { kind: "bad-signature", atSeq: link.seq };
      }
    }

    const hash = groupStateHash(link);
    hashes.push(hash);
    expectedPrev = hash;
  }

  const last = links[links.length - 1];
  return {
    kind: "verified",
    head: hashes[hashes.length - 1],
    hashes,
    members: last.members,
    membersAt: links.map(l => l.members),
    headAuthorUserId: last.authorUserId,
  };
}
