/**
 * Read a group's state chain, verify it, and keep the verified copy.
 *
 * The gateway SERVES the chain; it does not decide it. Everything that makes
 * the chain worth having happens here, on the receiving device: each link is
 * checked as a signed extension of the one before, back to a genesis that
 * extends nothing, against account keys this device pinned rather than keys the
 * gateway supplied alongside the answer.
 *
 * NOTHING IS STORED UNTIL THE WHOLE CHAIN VERIFIES. A partially-stored chain
 * would leave the local copy holding links whose ancestry was never confirmed,
 * and a later reader cannot tell those from checked ones. The chain is short —
 * one link per membership change over a group's life — so there is no pressure
 * to trade that away for incremental progress.
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { constantTimeEqual, fromBase64 } from "@/data/crypto/utils/encoding";
import { parseGroupStateChain } from "@/data/crypto/v2/groupStateWire";
import { logger } from "@/infrastructure/logger";
import {
  groupStateHash,
  verifyGroupStateChain,
  type ChainVerdict,
  type SignedGroupStateLink,
} from "@/data/crypto/v2/groupState";
import type { ChainVanishProofHolds } from "./chainVanishProof";

interface WireLink {
  seq: number;
  link_blob: string;
  author_user_id: string;
  author_sig: string;
  created_at: string;
}

export interface RefreshGroupStateInput {
  conversationId: string;
  /** This account, whose own key is not in the peer-trust tables. */
  selfUserId: string;
  selfAccountPublicKey: Uint8Array;
}

export interface RefreshGroupStateDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  groupState: GroupStateRepository;
  peerTrust: Pick<PeerTrustRepository, "findAccountIdentitiesFor">;
  rpc: Pick<RpcClient, "invoke">;
  /**
   * How a succession's proof is judged (`chainVanishProofHolds`). Every
   * production reader passes it; without it no succession verifies, and a
   * group whose owner vanished reads as refused from that link on.
   */
  vanishProofHolds?: ChainVanishProofHolds;
}

/**
 * A current participant as the server lists them with the chain — a PENDING
 * row included (`accepted: false`), with whether an admin invited them.
 */
export interface ServedMember {
  userId: string;
  role: string;
  accepted: boolean;
  /** An admin's invitation (`invited_by`), not the member's own join request. */
  invited: boolean;
}

/**
 * Whether the server counts this participant as in the group — for signing
 * anyone OUT of the chain (drainGroupDepartures) and for carrying a change
 * again (rebaseLostLinkAsThisAccount). In: accepted, or invited by an admin and
 * not yet answered — the invitation's own signed link lists them. Not in: a
 * join request still pending — the requester's own act, which must not keep a
 * leaver in the chain; an approval signs them back in.
 */
export function isPresent(member: ServedMember): boolean {
  return member.accepted || member.invited;
}

/**
 * Where a chain fetch's time went (ms): the server's answer, the authors' keys
 * read, the verification, and the store — its wait for the write lock apart
 * from the write. Steps not reached are 0 because they did not run, never
 * because they were not measured.
 */
export interface GroupStateFetchTiming {
  rpc_ms: number;
  anchors_ms: number;
  verify_ms: number;
  store_wait_ms: number;
  store_ms: number;
  /** Served links whose signatures this fetch checked — the ones not already held. */
  signatures_checked: number;
}

export interface RefreshGroupStateResult {
  timing: GroupStateFetchTiming;
  verdict: ChainVerdict;
  links: SignedGroupStateLink[];
  /**
   * The group's current members as the server read them with the chain — what
   * a member closing someone else's unsigned departure measures the chain
   * against. Null when the server did not say (an older function): unknown is
   * not "nobody", and nothing may be signed out on it.
   */
  servedMembers: ServedMember[] | null;
}

export async function refreshGroupState(
  input: RefreshGroupStateInput,
  deps: RefreshGroupStateDeps,
): Promise<RefreshGroupStateResult> {
  const timing: GroupStateFetchTiming = {
    rpc_ms: 0,
    anchors_ms: 0,
    verify_ms: 0,
    store_wait_ms: 0,
    store_ms: 0,
    signatures_checked: 0,
  };
  let mark = Date.now();
  // Asked only for what this device does not hold, in pages (`group-state.fetch`
  // serves at most a page, and a large group's chain is many). The held prefix
  // is read back from the store and checked with the rest as before.
  const heldRows = await deps.groupState.findChain(input.conversationId);
  const res = await fetchServedChain(deps.rpc, input.conversationId, heldRows);
  timing.rpc_ms = Date.now() - mark;

  const servedMembers = Array.isArray(res.members)
    ? res.members.map(m => ({
        userId: m.user_id,
        role: m.role ?? "",
        accepted: (m.acceptance_status ?? "ACCEPTED") === "ACCEPTED",
        invited: m.invited === true,
      }))
    : null;
  const wire = res.links ?? [];
  if (wire.length === 0) return { timing, verdict: { kind: "empty" }, links: [], servedMembers };

  // A LINK THAT DOES NOT PARSE is this group's verdict, never a throw: a pass
  // over many groups (the drains, the key pulls, the signed-prekey purge) must
  // not stop at the one a server serves junk for, or an older build wrote.
  // MUTATION: parsed with a throw — one role-less chain stops every group's drain.
  const parsed = parseGroupStateChain(wire);
  if (!parsed.ok) {
    noteUnreadable(input.conversationId, parsed.atSeq, parsed.reason);
    return {
      timing,
      verdict: { kind: "unreadable", atSeq: parsed.atSeq, reason: parsed.reason },
      links: [],
      servedMembers,
    };
  }
  const links = parsed.links;

  // Every author's account key, resolved BEFORE verification so the lookup is
  // one batched read rather than one per link.
  mark = Date.now();
  // A LINK BYTE-IDENTICAL TO ONE THIS DEVICE STORED IS NOT RE-CHECKED. What
  // makes skipping its signature safe is that those exact bytes were verified
  // when they were stored (nothing is stored before the whole chain verifies)
  // — not how fresh this read is. A deletion does not un-verify a signature, so
  // a read-connection snapshot that still shows rows a wipe has since removed
  // is as sound as one that has not yet seen rows stored since (which only
  // costs a re-check). A held position the server now serves differently is a
  // fork: it ends the prefix here, everything from it is checked, and
  // `appendNew` names it under the write lock.
  const held = heldRows;
  const heldAt = new Map(held.map(h => [h.seq, h]));
  let signaturesVerified = 0;
  while (signaturesVerified < wire.length) {
    const w = wire[signaturesVerified];
    const mine = heldAt.get(signaturesVerified);
    if (
      w.seq !== signaturesVerified ||
      !mine ||
      mine.link_blob !== w.link_blob ||
      mine.author_sig !== w.author_sig
    ) {
      break;
    }
    signaturesVerified += 1;
  }
  timing.signatures_checked = wire.length - signaturesVerified;
  // The keys this device holds for everyone the chain names are the
  // cross-check against what it records (3111) — the held links included: a key
  // verified since they were stored is held against them too.
  const namedIds = Array.from(
    new Set(links.flatMap(l => [l.authorUserId, ...l.members.map(m => m.userId)])),
  );
  const anchors = await deps.peerTrust.findAccountIdentitiesFor(
    namedIds.filter(id => id !== input.selfUserId),
  );
  const keyByUser = new Map<string, Uint8Array>(
    anchors.map(a => [a.peer_user_id, fromBase64(a.account_public_key)]),
  );
  // This account's own key does not live in the peer tables — it is not a peer
  // of itself — and a chain this device extended would otherwise report its own
  // author as unknown.
  keyByUser.set(input.selfUserId, input.selfAccountPublicKey);
  timing.anchors_ms = Date.now() - mark;

  mark = Date.now();
  // Checked against the keys the chain records (3111); the keys this device
  // has for the authors, and its own, are the cross-check.
  const verdict = verifyGroupStateChain(
    input.conversationId,
    links,
    id => keyByUser.get(id) ?? null,
    {
      signaturesVerified,
      self: { userId: input.selfUserId, accountPublicKey: input.selfAccountPublicKey },
      vanishProofHolds: deps.vanishProofHolds,
    },
  );
  timing.verify_ms = Date.now() - mark;
  if (verdict.kind === "wrong-group") {
    // A position inside the byte-identical prefix is a link this device holds.
    noteWrongGroup(
      input.conversationId,
      verdict.atSeq,
      verdict.atSeq < signaturesVerified ? "held" : "served",
    );
  }
  if (verdict.kind !== "verified") return { timing, verdict, links, servedMembers };

  const storeAsked = Date.now();
  let storeEntered = storeAsked;
  let forkedAt: number | null = null;
  await deps.db.runInTransaction(async tx => {
    storeEntered = Date.now();
    // Only what this device does not hold yet, after the held positions are
    // checked to be the same links (`appendNew`).
    ({ forkedAt } = await deps.groupState.appendNew(
      input.conversationId,
      // A ROW IS WHAT ITS VERIFIED LINK SAYS IT IS: its position, author and time
      // are the signed ones, never the fields sent beside the blob.
      // MUTATION: the served `seq` stored — the held copy no longer reads as a chain.
      links.map((link, i) => ({
        conversation_id: input.conversationId,
        seq: link.seq,
        link_blob: wire[i].link_blob,
        author_user_id: link.authorUserId,
        author_sig: wire[i].author_sig,
        created_at: link.createdAt,
      })),
      tx,
    ));
  });
  timing.store_wait_ms = storeEntered - storeAsked;
  timing.store_ms = Date.now() - storeEntered;
  if (forkedAt !== null) {
    return { timing, verdict: { kind: "forked", atSeq: forkedAt }, links, servedMembers };
  }

  return { timing, verdict, links, servedMembers };
}

interface ServedMemberWire {
  user_id: string;
  role?: string | null;
  acceptance_status?: string;
  invited?: boolean;
}

interface FetchPage {
  links?: WireLink[];
  members?: ServedMemberWire[];
  more?: boolean;
  /** The server's head; -1 when it holds no link. Absent: a server before pages. */
  head_seq?: number;
}

/**
 * The served chain as `refreshGroupState` reads it — from genesis, with the
 * membership — asking the server only for what lies past the held head.
 *
 * The held prefix is taken back from the store; the links past it come in pages
 * (`more`), the membership with the last. Two answers send it back to read
 * from genesis: a first link that does not extend the held head (another
 * history: the whole is read, and the held positions compared, so a fork is
 * named as one), and a server head behind the held one. A server that holds no
 * link at all answers an empty chain, as before pages. A server before pages
 * (no `head_seq`) answered the whole chain already.
 */
export async function fetchServedChain(
  rpc: Pick<RpcClient, "invoke">,
  conversationId: string,
  held: ReadonlyArray<WireLink>,
): Promise<{ links?: WireLink[]; members?: ServedMemberWire[] }> {
  const ask = (afterSeq: number) =>
    rpc.invoke<{ conversation_id: string; after_seq: number }, FetchPage>("group-state.fetch", {
      conversation_id: conversationId,
      after_seq: afterSeq,
    });
  type Followed =
    { whole: FetchPage } | { links: WireLink[]; members?: ServedMemberWire[]; headSeq: number };
  const follow = async (afterSeq: number): Promise<Followed> => {
    let page = await ask(afterSeq);
    if (page.head_seq === undefined) return { whole: page };
    const links: WireLink[] = [];
    for (;;) {
      const got = page.links ?? [];
      links.push(...got);
      if (!page.more) return { links, members: page.members, headSeq: page.head_seq };
      // MUTATION: `more` not followed — a large group is read short, and a link
      // built on it claims a position the server holds.
      if (got.length === 0)
        throw new Error("group-state.fetch: a page with more to come held no link");
      page = await ask(got[got.length - 1].seq);
      if (page.head_seq === undefined) throw new Error("group-state.fetch: a page without a head");
    }
  };
  const whole = async () => {
    const r = await follow(-1);
    return "whole" in r ? r.whole : { links: r.links, members: r.members };
  };
  if (held.length === 0) return whole();
  const headSeq = held.length - 1;
  const past = await follow(headSeq);
  if ("whole" in past) return past.whole;
  if (past.headSeq === -1) return { links: [], members: past.members };
  const first = past.links[0];
  // A link that does not parse is read with the whole, where it is named.
  const parsedEnds = parseGroupStateChain(first ? [held[headSeq], first] : []);
  const extendsHead =
    first === undefined ||
    (parsedEnds.ok &&
      constantTimeEqual(parsedEnds.links[1].prevStateHash, groupStateHash(parsedEnds.links[0])));
  if (past.headSeq < headSeq || !extendsHead) return whole();
  return { links: [...held, ...past.links], members: past.members };
}

/** The chains of another group already named in the log, by group, position and where met. */
const wrongGroupNoted = new Set<string>();

/**
 * Name a chain that is another group's, once per group, position and place: a
 * drain meets it on every pass. The group it names is never written: this
 * device has no business recording a group the server showed it.
 */
export function noteWrongGroup(
  conversationId: string,
  atSeq: number,
  where: "served" | "held",
): void {
  const key = `${conversationId}|${atSeq}|${where}`;
  if (wrongGroupNoted.has(key)) return;
  wrongGroupNoted.add(key);
  logger.error("groupState.chain_wrong_group", undefined, { conversationId, atSeq, where });
}

/** The unreadable chains already named in the log, by group, position and reason. */
const unreadableNoted = new Set<string>();

/**
 * Name a chain this device cannot read, once per group, position and reason —
 * a drain meets it on every pass, and a line per pass would drown the log.
 */
export function noteUnreadable(conversationId: string, atSeq: number, reason: string): void {
  const key = `${conversationId}|${atSeq}|${reason}`;
  if (unreadableNoted.has(key)) return;
  unreadableNoted.add(key);
  logger.warn("groupState.chain_unreadable", { conversationId, atSeq, reason });
}
