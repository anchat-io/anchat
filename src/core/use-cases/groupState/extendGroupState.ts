/**
 * Record a membership change as the next link of the group's chain.
 *
 * Called by the member who MAKES the change, and only by them. That is the
 * whole control: a membership nobody deliberately authorised is signed by
 * nobody, and shows up on every member's device as present-but-unattested. A
 * device that signed whatever the server reported would reduce the chain to a
 * rubber stamp — it would faithfully attest the gateway's own additions.
 *
 * IT RECORDS WHO IS AUTHORISED, NOT WHO HAS ACCEPTED.
 *
 * An invitation is signed when it is issued, not when it is taken up. The
 * alternative does not work: at the moment someone accepts, the only party
 * acting is the newcomer, and a newcomer is by construction not in the previous
 * state, so they may not sign (see `verifyGroupStateChain`). Authorisation is
 * also the set that matters for key distribution — you distribute to those
 * entitled to read, and whether they have opened the app yet is a different
 * question.
 *
 * IT FETCHES A MISSING KEY RATHER THAN OMITTING THE MEMBER. Signing a link that
 * leaves someone out because this device had not met them yet would make a
 * legitimate member look unattested on every other device — a false alarm, and
 * the thing that teaches people to ignore the real one.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { GroupMember } from "@/data/crypto/v2/canonical";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { parseGroupStateChain } from "@/data/crypto/v2/groupStateWire";
import {
  groupStateHash,
  judgePublicGroupChange,
  verifyGroupStateChain,
} from "@/data/crypto/v2/groupState";
import type { ChainVanishProofHolds } from "./chainVanishProof";
import {
  refreshPeerTrust,
  type RefreshPeerTrustDeps,
} from "@/core/use-cases/peerTrust/refreshPeerTrust";
import {
  appendGroupStateLink,
  buildGroupStateLink,
  type BuiltGroupStateLink,
} from "./appendGroupStateLink";
import { isPresent, refreshGroupState } from "./refreshGroupState";

export interface ExtendGroupStateInput {
  conversationId: string;
  selfUserId: string;
  selfAccountPublicKey: Uint8Array;
  // THE CHANGE: exactly one of add, remove, rekey, setRole, handOverTo, succeed.
  // A link makes one of the seven changes the chain allows; a call mixing two is
  // a caller's mistake, and throws rather than signing what readers refuse.
  /** Users becoming authorised, as MEMBER. */
  add?: readonly string[];
  /** Users losing authorisation. */
  remove?: readonly string[];
  /** One member's role between MEMBER and ADMIN — the owner's to sign. */
  setRole?: { userId: string; role: "ADMIN" | "MEMBER" };
  /** The owner leaves and crowns this admin (a transfer). */
  handOverTo?: string;
  /**
   * This admin takes the group of an owner whose account vanished, on the
   * vanish proof (`succeedVanishedOwner`).
   */
  succeed?: { proof: Uint8Array };
  /**
   * Append a link even when the membership is unchanged.
   *
   * Set when an account in the group — ours — revoked a device. Membership is
   * a set of ACCOUNTS, so nobody left; but a device that could read the group
   * no longer should, and the only thing that retires the keys it holds is the
   * head moving: every member's sender key and the archive key are re-minted
   * for a new head, and handed only to the devices current rosters list.
   */
  rekey?: boolean;
  /**
   * What becomes of the signed link. "publish" (the default) queues it as its
   * own `group-state.publish`. "return" hands it back unqueued, for a caller
   * that carries it INSIDE the operation it records — a departure, which the
   * server must apply in the same commit as the link: on separate lanes the
   * departure could land first, and a publish from someone no longer in the
   * group is refused for good, leaving the group's keys unrotated.
   */
  deliver?: "publish" | "return";
  /**
   * Remove only those the server says are gone, judged on the SAME read the
   * link is built on (`isPresent`). For a member closing someone else's
   * departure (drainGroupDepartures): a re-add landing between the decision and
   * the signature must not be signed out — the decision is made here, not
   * before.
   */
  removeOnlyGone?: boolean;
  /**
   * Add only those the admission's commit admits, judged on the SAME read the
   * link is built on: an id the server serves as a current, accepted
   * member is not added — the admission leaves that row as it is, and the
   * server refuses a link adding them (`link_adds_current_member`). A chain that
   * lacks a current member is repaired by a publish, never by an admission.
   */
  addOnlyAdmitted?: boolean;
  /** How a published link is queued (`deliver: "publish"`). */
  publish?: {
    /**
     * The membership op this link records. The link is not sent before it has
     * landed — on another lane it could reach the server first, and a member
     * closing a departure would read "gone" against a head that lists them.
     */
    parentOutboxId?: string | null;
    /** How many times this change has been signed again after losing its position. */
    rebaseGeneration?: number;
  };
  nowIso: string;
  /**
   * Filled with where the time went, for a caller that reports it (an
   * admission's `admission.handover_timing`). Left out, nothing is
   * measured.
   */
  timing?: ExtendTiming;
}

/**
 * Where an extension's time went (ms): the head read from the server, and the
 * identities of members this device had never met, fetched before they could be
 * signed in. No identity fetched: `peer_trust_ms` is null (not run, never 0) and
 * its count 0.
 */
export interface ExtendTiming {
  head_fetch_ms: number;
  peer_trust_ms: number | null;
  peer_trust_fetches: number;
}

export interface ExtendGroupStateDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  groupState: GroupStateRepository;
  peerTrust: PeerTrustRepository;
  /** For the refresh of a member never met — see `RefreshPeerTrustDeps.sessions`. */
  sessions: RefreshPeerTrustDeps["sessions"];
  revokedIds: RefreshPeerTrustDeps["revokedIds"];
  clock: RefreshPeerTrustDeps["clock"];
  outbox: OutboxRepository;
  rpc: Pick<RpcClient, "invoke">;
  accountIdentity: AccountIdentityKeyPair;
  /** How a succession is judged (see `RefreshGroupStateDeps`). */
  vanishProofHolds?: ChainVanishProofHolds;
}

export type ExtendResult =
  | { kind: "extended"; seq: number }
  /** Signed and handed back, not queued (`deliver: "return"`). */
  | { kind: "built"; seq: number; link: BuiltGroupStateLink["wire"] }
  /** The group has no chain yet. Ordinary for a group nobody has opened. */
  | { kind: "no-chain" }
  /**
   * A chain EXISTS but this device could not verify it, so it must not build
   * on it. Deliberately distinct from `no-chain`: one is a group that has not
   * started recording, the other is a device that cannot read the record — and
   * the second leaves a real membership change unattested, which is a finding,
   * not a state.
   */
  | { kind: "unverifiable"; reason: string }
  /** Nothing to record — the authorised set is unchanged. */
  | { kind: "unchanged" }
  /**
   * The change is not one this account's role in the head may make
   * (`judgePublicGroupChange`) — a plain member closing someone else's
   * departure, a role change by an admin. Nothing is signed: every reader
   * would refuse it.
   */
  | { kind: "not-allowed"; reason: string };

/** How many changes the input asks for; one, or none for a call that checks only. */
function changesAsked(input: ExtendGroupStateInput): number {
  return [
    (input.add?.length ?? 0) > 0,
    (input.remove?.length ?? 0) > 0,
    input.rekey === true,
    input.setRole !== undefined,
    input.handOverTo !== undefined,
    input.succeed !== undefined,
  ].filter(Boolean).length;
}

export async function extendGroupState(
  input: ExtendGroupStateInput,
  deps: ExtendGroupStateDeps,
): Promise<ExtendResult> {
  // MUTATION: a mixed call let through — an add and a drop in one link, which every reader refuses.
  if (changesAsked(input) > 1) {
    throw new Error("extendGroupState: one change per link");
  }
  // PULL THE HEAD BEFORE EXTENDING IT.
  //
  // `appendGroupStateLink` enqueues; it does not store. So the local chain
  // lags every link this device has just written, and a second change computed
  // against it works from a membership that is one step out of date — a
  // removal followed by a re-add reported "unchanged" and wrote nothing,
  // leaving a legitimate member unattested on every admin's screen.
  //
  // It also settles the race with another admin extending at the same time:
  // whoever publishes second builds on what actually landed rather than
  // colliding at a position already taken. One round trip, on a deliberate
  // user action, for a link that must be right.
  const headAsked = Date.now();
  const remote = await refreshGroupState(
    {
      conversationId: input.conversationId,
      selfUserId: input.selfUserId,
      selfAccountPublicKey: input.selfAccountPublicKey,
    },
    {
      db: deps.db,
      groupState: deps.groupState,
      peerTrust: deps.peerTrust,
      rpc: deps.rpc,
      vanishProofHolds: deps.vanishProofHolds,
    },
  );
  if (input.timing) input.timing.head_fetch_ms += Date.now() - headAsked;
  // A served chain this device cannot verify is not stored — so the local copy
  // below is behind it, and a link built on that copy claims a position the
  // server already holds. Every attempt would lose the same way (a departure
  // re-signed on every CONFLICT, forever), and a member who publishes junk at
  // the next position could hold anyone's leave off indefinitely. Nothing is
  // signed on a head this device could not read.
  if (remote.verdict.kind !== "verified" && remote.verdict.kind !== "empty") {
    return { kind: "unverifiable", reason: `served-chain-${remote.verdict.kind}` };
  }

  const rows = await deps.groupState.findChain(input.conversationId);
  if (rows.length === 0) return { kind: "no-chain" };
  // A departure's link rides in the departure op, not behind the publishes of
  // this chain in the outbox: a chain the server does not hold yet (a genesis
  // still queued) would get a link with nothing before it.
  if (input.deliver === "return" && remote.verdict.kind === "empty") {
    return { kind: "unverifiable", reason: "served-chain-empty" };
  }
  let remove = input.remove ?? [];
  if (input.removeOnlyGone) {
    if (!remote.servedMembers) return { kind: "unverifiable", reason: "membership-unknown" };
    const present = new Set(remote.servedMembers.filter(isPresent).map(m => m.userId));
    remove = remove.filter(id => !present.has(id));
  }

  let add = input.add ?? [];
  if (input.addOnlyAdmitted) {
    if (!remote.servedMembers) return { kind: "unverifiable", reason: "membership-unknown" };
    const current = new Set(remote.servedMembers.filter(m => m.accepted).map(m => m.userId));
    add = add.filter(id => !current.has(id));
  }

  // A stored link that does not parse: nothing is signed on it.
  const parsedRows = parseGroupStateChain(rows);
  if (!parsedRows.ok) return { kind: "unverifiable", reason: "unreadable" };
  const links = parsedRows.links;

  // Replayed before extending. Building on a head we have not checked would
  // sign our own name onto a history that might already be someone else's.
  // These are the STORED links, each signature checked when it was stored —
  // so the replay checks position, linkage and authorisation, not signatures
  // again (`verifyGroupStateChain`, `signaturesVerified`) — and every recorded
  // key against the keys this device holds now (3111). The same keys serve the
  // members this change adds.
  const anchors = await deps.peerTrust.findAccountIdentitiesFor(
    Array.from(new Set([...links.flatMap(l => l.members.map(m => m.userId)), ...add])).filter(
      id => id !== input.selfUserId,
    ),
  );
  const keyByUser = new Map<string, Uint8Array>(
    anchors.map(a => [a.peer_user_id, fromBase64(a.account_public_key)]),
  );
  keyByUser.set(input.selfUserId, input.selfAccountPublicKey);

  const verdict = verifyGroupStateChain(
    input.conversationId,
    links,
    id => keyByUser.get(id) ?? null,
    {
      signaturesVerified: links.length,
      self: { userId: input.selfUserId, accountPublicKey: input.selfAccountPublicKey },
      vanishProofHolds: deps.vanishProofHolds,
    },
  );
  if (verdict.kind !== "verified") {
    // Nothing is signed on a chain this device refuses — a key that disagrees
    // with one it holds above all. Reported as a finding so it is visible,
    // rather than collapsed into "there is no chain".
    return { kind: "unverifiable", reason: verdict.kind };
  }

  // THE HEAD'S MEMBERS WITH THEIR ROLES, AS THE CHAIN SIGNED THEM — never the
  // server's rows. Kept members keep their role; who may sign what is the
  // chain's to say, and a role read off the rows would let the server decide it.
  // MUTATION: roles rebuilt from the served rows — a promotion the chain never
  // signed rides into this device's next link.
  const head = links[links.length - 1];
  const next = new Map<string, GroupMember>(head.members.map(m => [m.userId, m]));
  for (const id of remove) next.delete(id);
  // A RE-ADMISSION OF SOMEONE THE HEAD LISTS AS A MANAGER is never signed: their
  // departure was never closed, so the link would keep them an admin (or the
  // owner) in the chain while the admission writes their row as a member, and
  // nothing moves a role the two hold differently. The owner's removal lands
  // first; the admission then adds them as a member. The gateway refuses it too.
  // MUTATION: the listed role not asked — a re-added admin stays one in the chain alone.
  if (add.some(id => (next.get(id)?.role ?? "MEMBER") !== "MEMBER")) {
    return { kind: "not-allowed", reason: "readds-listed-manager" };
  }
  await addMembers(next, add, verdict.membersAt, keyByUser, input, deps);
  const moved = moveRoles(next, head.members, input);
  if (moved.kind === "unchanged" && input.setRole) {
    return roleAlreadyRecorded(input.setRole, remote.servedMembers);
  }
  if (moved.kind !== "ok") return moved;

  const members = Array.from(next.values());
  // An add of someone the chain still lists: they left without their departure
  // being recorded (before departures were signed, offline, a declined invite)
  // and come back now. The set looks unchanged, but they were away — the head
  // must move all the same, or nobody mints a key for them and the group goes
  // on under keys they may hold from before.
  const readded = add.some(id => head.members.some(v => v.userId === id));
  const roleOrOwner =
    input.setRole !== undefined || input.handOverTo !== undefined || input.succeed !== undefined;
  if (
    !input.rekey &&
    !readded &&
    !roleOrOwner &&
    members.length === head.members.length &&
    members.every(m => head.members.some(v => v.userId === m.userId))
  ) {
    return { kind: "unchanged" };
  }
  // The author signs themselves out last: a member leaving is still a member of
  // the state BEFORE their departure, which is what authorises the link.
  const seq = links.length;
  const linkInput = {
    conversationId: input.conversationId,
    seq,
    prevStateHash: groupStateHash(head),
    members,
    proof: input.succeed?.proof ?? null,
    authorUserId: input.selfUserId,
    nowIso: input.nowIso,
  };
  // NEVER SIGN WHAT A READER REFUSES: the same rule every member runs on every
  // link, run before the signature. A link refused there claims its position
  // for good, and nobody could sign past it.
  // MUTATION: the pre-sign judgement skipped — a plain member signs a removal
  // the gateway refuses, and the device retries it for ever.
  const change = judgePublicGroupChange(
    head.members,
    { ...head, ...linkInput, createdAt: input.nowIso },
    { vanishProofHolds: deps.vanishProofHolds },
  );
  if (change === null) return { kind: "not-allowed", reason: "change-not-allowed" };
  if (input.deliver === "return") {
    return { kind: "built", seq, link: buildGroupStateLink(linkInput, deps.accountIdentity).wire };
  }
  await appendGroupStateLink(
    {
      ...linkInput,
      parentOutboxId: input.publish?.parentOutboxId ?? null,
      rebaseGeneration: input.publish?.rebaseGeneration ?? 0,
    },
    {
      db: deps.db,
      outbox: deps.outbox,
      accountIdentity: deps.accountIdentity,
    },
  );
  return { kind: "extended", seq };
}

/**
 * A role change the chain already holds is landed only when the server's row
 * holds it too. When the row says otherwise the two disagree, and saying
 * "already recorded" would settle an op that changed nothing on the server:
 * it is refused instead, and the op's failure reconciles the row.
 */
function roleAlreadyRecorded(
  setRole: { userId: string; role: string },
  servedMembers: ReadonlyArray<{ userId: string; role: string }> | null,
): ExtendResult {
  if (!servedMembers) return { kind: "unverifiable", reason: "membership-unknown" };
  const row = servedMembers.find(m => m.userId === setRole.userId);
  // MUTATION: the chain's word alone — an op the server never applied is settled as done.
  return row?.role === setRole.role
    ? { kind: "unchanged" }
    : { kind: "not-allowed", reason: "chain-and-rows-disagree" };
}

/**
 * The role moves a change asks for, applied to `next`: a role between MEMBER and
 * ADMIN, a hand-over (this account out, the heir crowned), a succession (the
 * owner out, this admin crowned). `ok`, or why it cannot be built.
 */
function moveRoles(
  next: Map<string, GroupMember>,
  before: ReadonlyArray<GroupMember>,
  input: ExtendGroupStateInput,
): { kind: "ok" } | { kind: "unchanged" } | { kind: "not-allowed"; reason: string } {
  if (input.setRole) {
    const target = next.get(input.setRole.userId);
    if (!target) return { kind: "not-allowed", reason: "target-not-in-head" };
    if (target.role === input.setRole.role) return { kind: "unchanged" };
    next.set(target.userId, { ...target, role: input.setRole.role });
  }
  if (input.handOverTo !== undefined) {
    const heir = next.get(input.handOverTo);
    if (!heir || input.handOverTo === input.selfUserId) {
      return { kind: "not-allowed", reason: "heir-not-in-head" };
    }
    next.delete(input.selfUserId);
    next.set(heir.userId, { ...heir, role: "OWNER" });
  }
  if (input.succeed) {
    const owner = before.find(m => m.role === "OWNER");
    const self = next.get(input.selfUserId);
    if (!owner || !self || owner.userId === input.selfUserId) {
      return { kind: "not-allowed", reason: "no-owner-to-succeed" };
    }
    next.delete(owner.userId);
    next.set(self.userId, { ...self, role: "OWNER" });
  }
  return { kind: "ok" };
}

/**
 * The members an add brings in, each as MEMBER, under the key the chain first
 * recorded for them, or the one this device holds, or one it fetches.
 */
async function addMembers(
  next: Map<string, GroupMember>,
  add: readonly string[],
  membersAt: ReadonlyArray<ReadonlyArray<{ userId: string; accountPublicKey: Uint8Array }>>,
  keyByUser: Map<string, Uint8Array>,
  input: ExtendGroupStateInput,
  deps: ExtendGroupStateDeps,
): Promise<void> {
  // THE KEY THE CHAIN FIRST RECORDED for everyone it ever listed (3111): a
  // user id keeps that key for good, and this device's own verifier refuses
  // any link that lists them under another. So a re-add after a departure
  // takes it from the chain — never from the gateway, which could serve
  // another, and have this device sign a link every member (itself included)
  // then refuses, leaving the group's chain stuck for good. A key
  // this device holds that differs has already been refused
  // above: the held keys of the ids being added were compared with the chain.
  const firstRecorded = new Map<string, Uint8Array>();
  for (const state of membersAt) {
    for (const m of state) {
      if (!firstRecorded.has(m.userId)) firstRecorded.set(m.userId, m.accountPublicKey);
    }
  }
  for (const id of add) {
    if (next.has(id)) continue;
    // A newcomer is a MEMBER: only the owner makes an admin, by its own link.
    const recorded = firstRecorded.get(id);
    if (recorded) {
      next.set(id, { userId: id, accountPublicKey: recorded, role: "MEMBER" });
      continue;
    }
    next.set(id, {
      userId: id,
      accountPublicKey: await keyOf(id, keyByUser, input, deps),
      role: "MEMBER",
    });
  }
}

/** A member's account key: held, or fetched for one this device never met. */
async function keyOf(
  id: string,
  keyByUser: Map<string, Uint8Array>,
  input: ExtendGroupStateInput,
  deps: ExtendGroupStateDeps,
): Promise<Uint8Array> {
  const held = keyByUser.get(id);
  if (held) return held;
  const found = await deps.peerTrust.findAccountIdentity(id);
  if (found) return fromBase64(found.account_public_key);
  // Never met on this device. Fetching is the point: omitting them would
  // publish a link that says this person is not in a group they are in.
  const trustAsked = Date.now();
  await refreshPeerTrust(
    { peerUserId: id, nowIso: input.nowIso },
    {
      db: deps.db,
      rpc: deps.rpc,
      peerTrust: deps.peerTrust,
      sessions: deps.sessions,
      revokedIds: deps.revokedIds,
      clock: deps.clock,
    },
  );
  if (input.timing) {
    input.timing.peer_trust_ms = (input.timing.peer_trust_ms ?? 0) + Date.now() - trustAsked;
    input.timing.peer_trust_fetches += 1;
  }
  const fetched = await deps.peerTrust.findAccountIdentity(id);
  if (!fetched) throw new Error(`extendGroupState: no account identity for ${id}`);
  return fromBase64(fetched.account_public_key);
}
