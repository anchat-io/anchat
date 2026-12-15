/**
 * A VANISHED MEMBER LEAVES THE GROUP, ON EVERY DEVICE.
 *
 * Seen on phones: a group's old member vanished. The Pixel, which held no verified roster
 * for it (a co-member, not a contact), could not judge the door's `ACCOUNT_VANISHED` proof and
 * retried its copy at every boot; the iPhones, tombstoned on the server's word, still owed it
 * the group's key at every send; and nothing ever took it out of the head, which only a signed
 * link changes and the vanished account can no longer sign.
 *
 * THE GROUP'S OWN PIN (amendments A1). Every head that lists a member ACCEPTED records its
 * account key and the roster head the log verified for it (`group_log_member_keys`). A vanish
 * proof's links must walk FORWARD from that recorded head, under that key, by the one chain
 * rule (`walkChain`; the recorded head's link itself verified standalone, as `RosterClaimVerifier`
 * starts a claim's walk), up to the version the statement was signed over, which may not lie
 * below the recorded one; the statement is then judged as every vanish is
 * (`judgeVanishStatement`). An INVITED listing, or a member whose roster head this device never
 * recorded, anchors nothing. Every live head that lists the member ACCEPTED must name the same
 * account key, or no group anchors the proof (`peer_vanish.anchor_conflict`). Such a verdict
 * holds in the groups whose anchor verified it, and only there (`group_member_vanished`).
 *
 * THE REMOVAL. Only a signed link moves the head, so an OWNER or ADMIN device queues
 * the `remove` (an invitee's `cancel`) in the transaction that verified the vanish, after asking
 * the rules over the head it holds (`judgeChange`): what they refuse is never queued, by name
 * (`group.vanished_member_removal_refused`). A vanished OWNER can be removed by nobody, and an
 * ADMIN only by the owner: such a group keeps the account in its head, and the key hand-over
 * stops owing it (`keyNotOwedTo`, read by `owedKeyDevices`). A removal already queued is not
 * queued again; two admins racing settle as the second's `GROUP_ALREADY_GONE` (the builder).
 *
 * THE DAILY PASS. A device that verified the vanish before this build, or whose
 * removal was lost, queues it again at the group log's daily read. A member the server says
 * vanished (`isUserPurged`: the tombstone `account.purged` writes) and this device never
 * verified is asked through its door, once per pass: the door's `ACCOUNT_VANISHED { proof }`
 * is what verifies it. The server's word alone never stops the hand-over.
 */

import type { DoorLiveness } from "@/infrastructure/delivery/contactLiveness";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { GroupRuleError } from "@/data/crypto/v2/groupRules";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import {
  verifyStandaloneLink,
  walkChain,
  type RosterChainHead,
} from "@/data/crypto/v2/rosterChain";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import type { RosterHead } from "@/data/crypto/v2/glogState";
import { isUserPurged, isVanishVerified } from "@/data/repositories/purgedUsers";
import { keyNotOwedTo } from "@/data/repositories/groupMemberVanished";
import type { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { logHead } from "@/infrastructure/grouplog/head";
import {
  judgeVanishStatement,
  type GroupVanishVerdict,
  type VanishStatement,
  type VanishVerdict,
} from "@/core/use-cases/dm/peerVanished";
import type { GroupFlowsRuntime } from "./groupFlowsRuntime";
import { judgeChange, queueGroupChange } from "./authorLink";

type AnchorStore = Pick<GroupLogStore, "liveConversations" | "load" | "memberKeys">;

/** The proof's roster links (`{ roster_blob, account_sig, cosig }`), or why they are not. */
function parseProofLinks(userId: string, raw: unknown): SignedRoster[] | string {
  if (!Array.isArray(raw)) return "the proof carries no roster links";
  const out: SignedRoster[] = [];
  for (const l of raw as Array<{ roster_blob?: unknown; account_sig?: unknown; cosig?: unknown }>) {
    if (
      !l ||
      typeof l.roster_blob !== "string" ||
      typeof l.account_sig !== "string" ||
      typeof l.cosig !== "string"
    ) {
      return "a roster link is malformed";
    }
    let link: SignedRoster;
    try {
      link = parseRosterBlob(l.roster_blob, l.account_sig, l.cosig);
    } catch (err) {
      return `a roster link is malformed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (link.userId !== userId) return "a roster link names another account";
    out.push(link);
  }
  return out;
}

/**
 * The statement judged under the roster the proof's links reach FROM the head the group
 * recorded for the member, under the account key the group recorded. Pure.
 */
export function judgeFromRecordedHead(
  userId: string,
  st: VanishStatement,
  links: readonly SignedRoster[],
  accountPublicKey: Uint8Array,
  recorded: RosterHead,
  notAfterMs: number,
): VanishVerdict {
  // A statement over a roster older than the one the group recorded: backdated, or replayed.
  // The walk below would refuse it too (no link starts at the recorded head); this says why.
  // MUTATION: not checked — refused all the same, but the reason no longer names the backdating.
  if (st.roster_version < recorded.version) {
    return {
      kind: "unverifiable",
      reason: `signed over v${st.roster_version}, below the recorded v${recorded.version}`,
    };
  }
  const chain = links
    .filter(l => l.rosterVersion >= recorded.version && l.rosterVersion <= st.roster_version)
    .sort((a, b) => a.rosterVersion - b.rosterVersion);
  const first = chain[0];
  if (
    !first ||
    first.rosterVersion !== recorded.version ||
    !constantTimeEqual(rosterLinkHash(first), recorded.hash)
  ) {
    return { kind: "unverifiable", reason: "the links do not start at the recorded head" };
  }
  // The walk extends this link and never re-checks it: its own signatures, under the key the
  // group pins, are what make the start the member's (as `RosterClaimVerifier` starts a claim's).
  // MUTATION: not checked — a start signed under another account key passes as the member's.
  if (!verifyStandaloneLink(first, accountPublicKey)) {
    return { kind: "unverifiable", reason: "the recorded head does not verify under the key" };
  }
  const start: RosterChainHead = {
    roster: first,
    hash: rosterLinkHash(first),
    // Not read by `extendChain` (it carries the root through); this walk pins nothing.
    rootHash: new Uint8Array(32),
    revokedEver: new Set(first.revoked.map(r => r.deviceId)),
  };
  // MUTATION: the links not walked (the statement judged under the last link as served) — a
  // link not signed under the group's key, naming a device of the forger's, passes.
  const walk = walkChain(start, chain.slice(1), userId, accountPublicKey, null, notAfterMs);
  if (walk.kind === "stopped") {
    const at = walk.at;
    return {
      kind: "unverifiable",
      reason: `the links stop: ${at.kind === "refused" ? at.reason : at.kind}`,
    };
  }
  if (walk.head.roster.rosterVersion !== st.roster_version) {
    return { kind: "unverifiable", reason: `the links do not reach v${st.roster_version}` };
  }
  return judgeVanishStatement(userId, st, walk.head.roster);
}

/**
 * The proof judged through every live group head that lists `userId` ACCEPTED, read
 * through `tx` (no network, no write). `vanished` names the groups whose anchor verified it.
 */
export async function judgeVanishViaGroups(
  deps: { store: AnchorStore; nowMs: () => number },
  tx: Tx,
  userId: string,
  st: VanishStatement,
  rawLinks: unknown,
): Promise<GroupVanishVerdict> {
  const anchors: Array<{ conversationId: string; key: Uint8Array; recorded: RosterHead | null }> =
    [];
  // What the heads say of the account, told apart (no head, listed invited, not listed): one
  // reason for three facts hid which one stopped the judgement.
  let live = 0;
  let invited = 0;
  for (const conversationId of await deps.store.liveConversations(tx)) {
    live++;
    const head = await logHead(deps.store, conversationId, tx);
    const m = head?.link.members.find(x => x.userId === userId);
    if (m && m.status !== "ACCEPTED") invited++;
    // MUTATION: an INVITED listing anchors too — an invitation's key, never accepted, judges.
    if (!m || m.status !== "ACCEPTED") continue;
    const keys = (await deps.store.memberKeys(conversationId, tx)).get(userId);
    anchors.push({ conversationId, key: m.accountPublicKey, recorded: keys?.rosterHead ?? null });
  }
  if (anchors.length === 0) {
    return {
      kind: "unverifiable",
      reason:
        invited > 0
          ? `listed only as invited (${invited} of ${live} live groups)`
          : `no head of the ${live} live groups lists them`,
    };
  }
  // Two pins of one account that disagree: neither is believed.
  // MUTATION: not compared — the group whose key a forger chose verifies the forger's proof.
  if (anchors.some(a => !constantTimeEqual(a.key, anchors[0].key))) {
    logger.warn("peer_vanish.anchor_conflict", { groups: anchors.length });
    return { kind: "unverifiable", reason: "the groups name different account keys" };
  }
  const links = parseProofLinks(userId, rawLinks);
  if (typeof links === "string") return { kind: "unverifiable", reason: links };
  const notAfter = deps.nowMs() + ISSUED_AT_FUTURE_SKEW_MS;
  const verified: string[] = [];
  let signedAt: string | null = null;
  let reason = "no group recorded their roster head";
  for (const a of anchors) {
    if (!a.recorded) continue;
    const v = judgeFromRecordedHead(userId, st, links, a.key, a.recorded, notAfter);
    if (v.kind === "vanished") {
      verified.push(a.conversationId);
      signedAt = v.signedAt;
    } else {
      reason = v.reason;
    }
  }
  if (verified.length === 0 || signedAt === null) return { kind: "unverifiable", reason };
  return { kind: "vanished", signedAt, conversationIds: verified };
}

/** What a removal is queued with: the flows' outbox and store, the rules, this account. */
export type VanishedRemovalRuntime = Pick<
  GroupFlowsRuntime,
  "outbox" | "store" | "selfUserId" | "ruleContext" | "now"
>;

/**
 * In every live group of `groups` ("all": every live group) whose head lists `userId`
 * and names this account OWNER or ADMIN, the rules asked over the head held, the removal (an
 * invitee's `cancel`) queued in `tx` unless one is queued already. Answers how many were queued.
 */
export async function queueVanishedRemovals(
  rt: VanishedRemovalRuntime,
  tx: Tx,
  userId: string,
  groups: readonly string[] | "all",
): Promise<number> {
  const live = await rt.store.liveConversations(tx);
  const scope = groups === "all" ? live : live.filter(c => groups.includes(c));
  let queued = 0;
  for (const conversationId of scope) {
    const head = await logHead(rt.store, conversationId, tx);
    const target = head?.link.members.find(m => m.userId === userId);
    const me = head?.link.members.find(m => m.userId === rt.selfUserId);
    if (!head || !target || target.userId === rt.selfUserId) continue;
    // A member's device signs no removal: it does not ask the rules for one either.
    // MUTATION: any member asks — refused by the rules, and said by name every day on every device.
    if (!me || me.status !== "ACCEPTED" || (me.role !== "OWNER" && me.role !== "ADMIN")) continue;
    // MUTATION: not checked — the daily pass queues a second removal while the first is on its way.
    const already = (await rt.store.overlaysOf(conversationId, tx)).some(o => {
      const i = JSON.parse(o.intent) as { kind: string; userIds?: string[] };
      return (i.kind === "remove" || i.kind === "cancel") && !!i.userIds?.includes(userId);
    });
    if (already) continue;
    const kind = target.status === "ACCEPTED" ? "remove" : "cancel";
    try {
      // MUTATION: not judged — a vanished owner's removal is queued every day and refused.
      await judgeChange(
        rt,
        head,
        kind,
        { members: head.link.members.filter(m => m.userId !== userId) },
        tx,
      );
    } catch (err) {
      if (!(err instanceof GroupRuleError)) throw err;
      logger.info("group.vanished_member_removal_refused", {
        conversation_id: conversationId,
        why: err.reason,
      });
      continue;
    }
    await queueGroupChange(
      rt,
      tx,
      conversationId,
      kind === "remove"
        ? { kind: "remove", userIds: [userId], ban: false }
        : { kind: "cancel", userIds: [userId] },
    );
    logger.info("group.vanished_member_removal_queued", { conversation_id: conversationId });
    queued++;
  }
  return queued;
}

export interface VanishedMembersPassDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  store: Pick<GroupLogStore, "liveConversations" | "load">;
  selfUserId: string;
  queueRemovals: (tx: Tx, userId: string, groups: readonly string[]) => Promise<number>;
  /**
   * Whether this device holds a verified roster for the account that lists a device live now,
   * through `tx`. A member it holds none for (or one whose every entry ended) reaches nothing (no key is handed, no copy planned), so nothing else would
   * ever meet its door's `ACCOUNT_VANISHED`: the pass asks.
   */
  rosterHeld: (tx: Tx, userId: string) => Promise<boolean>;
  /**
   * One door read to the account (`door.keys` through a contact door it handed this account);
   * a door's `ACCOUNT_VANISHED { proof }` is judged by the vanish flow (`PeerVanished`). Answers
   * what came of it.
   */
  askDoor: (userId: string) => Promise<DoorLiveness>;
}

/**
 * The daily read's step: every member of a live group whose vanish this device verified
 * has its removal queued (an admin device; idempotent); every member the server says vanished
 * and this device never verified is asked through its door, once.
 */
export async function vanishedMembersPass(
  deps: VanishedMembersPassDeps,
): Promise<{ queued: number; asked: number }> {
  const { verified, unproved } = await deps.db.runInTransaction(async tx => {
    const verified = new Map<string, string[]>();
    const unproved = new Set<string>();
    for (const conversationId of await deps.store.liveConversations(tx)) {
      const head = await logHead(deps.store, conversationId, tx);
      if (!head) continue;
      const others = head.link.members.map(m => m.userId).filter(u => u !== deps.selfUserId);
      // The head's membership as this pass reads it, counts only: what the list on screen and
      // the key owing are held against (a member shown that no head anchored).
      const proved = await keyNotOwedTo(tx, conversationId, others);
      let purged = 0;
      let unreachable = 0;
      let unprovedHere = 0;
      for (const userId of others) {
        if (proved.has(userId)) {
          verified.set(userId, [...(verified.get(userId) ?? []), conversationId]);
          continue;
        }
        const isPurged = await isUserPurged(tx, userId);
        const reachable = await deps.rosterHeld(tx, userId);
        if (isPurged) purged++;
        if (!reachable) unreachable++;
        if (
          // The server's word (a tombstone), or a member this device can reach nothing of: its
          // door is asked once, and only the proof it answers with decides.
          // MUTATION: the tombstone alone — a member no copy reaches is owed the key for ever.
          (isPurged || !reachable) &&
          // A global record answers for every group (`keyNotOwedTo` read it above).
          !(await isVanishVerified(tx, userId))
        ) {
          unproved.add(userId);
          unprovedHere++;
        }
      }
      // The head's membership as this pass reads it, counts only, and this account's role in it:
      // which fact stopped a removal is said, never inferred.
      const me = head.link.members.find(m => m.userId === deps.selfUserId);
      logger.info("group.vanished_members_head", {
        conversation_id: conversationId,
        accepted: head.link.members.filter(m => m.status === "ACCEPTED").length,
        invited: head.link.members.filter(m => m.status !== "ACCEPTED").length,
        self_role: me ? me.role : null,
        verified: others.filter(u => proved.has(u)).length,
        purged,
        unreachable,
        unproved: unprovedHere,
      });
    }
    return { verified, unproved };
  });
  let queued = 0;
  for (const [userId, groups] of verified) {
    queued += await deps.db.runInTransaction(tx => deps.queueRemovals(tx, userId, groups));
  }
  let asked = 0;
  // MUTATION: never asked — a member tombstoned on the server's word is owed the key for ever.
  for (const userId of [...unproved].sort()) {
    asked++;
    try {
      const outcome = await deps.askDoor(userId);
      logger.info("group.vanished_member_door_asked", { outcome });
    } catch (err) {
      // One account's door failing is said by name; the others are asked all the same.
      logger.warn("group.vanished_member_door_ask_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  logger.info("group.vanished_members_pass", { queued, asked });
  return { queued, asked };
}
