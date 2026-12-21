/**
 * Keep the link this device's own admission carried, the moment the server took
 * it.
 *
 * An admission's link rides inside the admission (`deliver: "return"`,
 * admissionSigning) and is never queued as a publish, so the local chain did not
 * hold it until the next fetch. The key hand-over that follows the admission is
 * gated on the newcomer being in the verified head, found it missing, and read
 * the whole chain from the server again — about half a second, on the path from
 * the admin's tap to the newcomer reading the group.
 *
 * WHAT MAKES STORING IT HERE SOUND. Not that the admission was acknowledged: an
 * ok answer says the admission is applied, not which link stands — a retry that
 * signed again (its first send committed, the retry was told the position was
 * taken) is answered from the first send's record, naming the FIRST link. So the
 * answer itself names the link the server holds, its position and the SHA-256 of
 * its `author_sig` (`oh.GroupStateLink.HeldAnswer`, join-request-approve and
 * participant-add, in the committed reply and the recorded one alike), and the
 * link is kept only when that is exactly the link this device sent. An answer
 * that names none (an older server) keeps nothing. And the link
 * is stored only as the next link of the chain this device already holds, verified
 * with it: its position, its `prev_state_hash`, its author's standing and its own
 * signature (`verifyGroupStateChain`, the held links' signatures counted as
 * checked, as every reader counts them). The table's rule stands — nothing is
 * stored that this device did not verify. Anything else (a held chain that is
 * behind or ahead, another link at the position) stores nothing and says why; the
 * hand-over then reads the chain as it always did.
 */

import type { Tx } from "@/infrastructure/db";
import type { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { constantTimeEqual, fromBase64, stringToBytes, toHex } from "@/data/crypto/utils/encoding";
import { sha256 } from "@/data/crypto/core";
import { parseGroupStateChain, parseGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import {
  groupStateHash,
  verifyGroupStateChain,
  type SignedGroupStateLink,
} from "@/data/crypto/v2/groupState";
import type { ChainVanishProofHolds } from "./chainVanishProof";

export type OwnAdmissionLinkRecord =
  /** Stored as the chain's new head. */
  | { kind: "stored"; seq: number }
  /** Already held, the same bytes (a fetch stored it first). */
  | { kind: "held"; seq: number }
  | {
      kind: "skipped";
      reason:
        | "malformed"
        /** The answer names no link: an older server. Nothing kept. */
        | "ack-names-no-link"
        /** The answer names another link than the one sent: the server holds that one. */
        | "ack-names-another-link"
        /** No signed-in account, or no account identity, on this device now. */
        | "no-account"
        | "not-own"
        /** The held chain does not end right before it: behind, or a gap. */
        | "not-next"
        /** Another link is held at its position: a fork, for the next fetch to name. */
        | "position-differs"
        /** It does not verify as the next link of the held chain. */
        | "unverified"
        /**
         * Under the write lock, a held position read differently than before the
         * verification (a fetch stored another link there meanwhile).
         */
        | "moved"
        /** The conversation was erased here. */
        | "closed";
    };

export interface RecordOwnAdmissionLinkDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  groupState: Pick<GroupStateRepository, "findChainFresh" | "appendNew">;
  peerTrust: Pick<PeerTrustRepository, "findAccountIdentitiesFor">;
  /** How a succession in the held chain is judged (see `RefreshGroupStateDeps`). */
  vanishProofHolds?: ChainVanishProofHolds;
}

export async function recordOwnAdmissionLink(
  input: {
    conversationId: string;
    /** The `group_state_link` the acknowledged admission carried. */
    link: unknown;
    /** The admission's answer, which names the link the server holds. */
    ack: unknown;
    selfUserId: string;
    selfAccountPublicKey: Uint8Array;
  },
  deps: RecordOwnAdmissionLinkDeps,
): Promise<OwnAdmissionLinkRecord> {
  const wire = input.link as {
    seq?: unknown;
    link_blob?: unknown;
    author_sig?: unknown;
    created_at?: unknown;
  } | null;
  if (
    !wire ||
    typeof wire.seq !== "number" ||
    typeof wire.link_blob !== "string" ||
    typeof wire.author_sig !== "string" ||
    typeof wire.created_at !== "string"
  ) {
    return { kind: "skipped", reason: "malformed" };
  }
  let link: SignedGroupStateLink;
  try {
    link = parseGroupStateLinkBlob(wire.link_blob, wire.author_sig);
  } catch {
    return { kind: "skipped", reason: "malformed" };
  }
  if (link.seq !== wire.seq || link.conversationId !== input.conversationId) {
    return { kind: "skipped", reason: "malformed" };
  }
  if (link.authorUserId !== input.selfUserId) return { kind: "skipped", reason: "not-own" };

  const answered = (input.ack as { group_state_link?: unknown } | null)?.group_state_link as
    { seq?: unknown; author_sig_sha256?: unknown } | undefined;
  if (
    !answered ||
    typeof answered.seq !== "number" ||
    typeof answered.author_sig_sha256 !== "string"
  ) {
    return { kind: "skipped", reason: "ack-names-no-link" };
  }
  if (
    answered.seq !== link.seq ||
    answered.author_sig_sha256 !== toHex(sha256(stringToBytes(wire.author_sig)))
  ) {
    return { kind: "skipped", reason: "ack-names-another-link" };
  }

  // Fresh: the read connection may not show a link a fetch just stored.
  const held = await deps.groupState.findChainFresh(input.conversationId);
  const atSeq = held.find(h => h.seq === link.seq);
  if (atSeq) {
    return atSeq.link_blob === wire.link_blob && atSeq.author_sig === wire.author_sig
      ? { kind: "held", seq: link.seq }
      : { kind: "skipped", reason: "position-differs" };
  }
  // A held chain behind the server's (or with a gap) is not the base this link
  // was built on: named, and left to the next fetch.
  if (held.length !== link.seq || held.some((h, i) => h.seq !== i)) {
    return { kind: "skipped", reason: "not-next" };
  }

  const parsedHeld = parseGroupStateChain(held);
  if (!parsedHeld.ok) return { kind: "skipped", reason: "unverified" };
  const heldLinks = parsedHeld.links;
  const links = [...heldLinks, link];
  const named = Array.from(
    new Set(links.flatMap(l => [l.authorUserId, ...l.members.map(m => m.userId)])),
  ).filter(id => id !== input.selfUserId);
  const keyByUser = new Map<string, Uint8Array>(
    (await deps.peerTrust.findAccountIdentitiesFor(named)).map(a => [
      a.peer_user_id,
      fromBase64(a.account_public_key),
    ]),
  );
  keyByUser.set(input.selfUserId, input.selfAccountPublicKey);
  // The held links' signatures were checked when they were stored; this link's
  // is checked here, with its position, linkage and the author's standing.
  const verdict = verifyGroupStateChain(
    input.conversationId,
    links,
    id => keyByUser.get(id) ?? null,
    {
      signaturesVerified: heldLinks.length,
      self: { userId: input.selfUserId, accountPublicKey: input.selfAccountPublicKey },
      vanishProofHolds: deps.vanishProofHolds,
    },
  );
  if (verdict.kind !== "verified" || !constantTimeEqual(verdict.head, groupStateHash(link))) {
    return { kind: "skipped", reason: "unverified" };
  }

  return deps.db.runInTransaction(async tx => {
    if (await isConversationClosed(tx, input.conversationId)) {
      return { kind: "skipped", reason: "closed" } as const;
    }
    // The held positions are compared again under the write lock (`appendNew`):
    // a chain that moved since the read stores nothing.
    const { stored, forkedAt } = await deps.groupState.appendNew(
      input.conversationId,
      [
        ...held,
        {
          conversation_id: input.conversationId,
          seq: link.seq,
          link_blob: wire.link_blob as string,
          author_user_id: link.authorUserId,
          author_sig: wire.author_sig as string,
          // The time the link signs, as every stored row takes it.
          created_at: link.createdAt,
        },
      ],
      tx,
    );
    if (forkedAt !== null) return { kind: "skipped", reason: "moved" } as const;
    return stored > 0
      ? ({ kind: "stored", seq: link.seq } as const)
      : ({ kind: "held", seq: link.seq } as const);
  });
}
