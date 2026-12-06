/**
 * Record a group's membership as a signed link on its state chain.
 *
 * Every membership change after genesis is queued here. The genesis itself is
 * built by the same `buildGroupStateLink` and rides inside the group's creation
 * (`createGroup`): it is the creator alone, as the owner, and nobody else ever
 * writes one — a member writing a genesis on an empty chain would crown itself.
 *
 * IT REFUSES RATHER THAN GUESSES. A link can only be written when this device
 * holds the account key of EVERY member: the whole value of the chain is that a
 * verifier can check who is in the group against keys it confirmed, and a link
 * naming a member whose key we invented, defaulted or omitted is a link that
 * says something we do not know. The chain's guarantee is that an unsanctioned add
 * is visible; a writer that fills gaps silently is how an unsanctioned add
 * becomes invisible again.
 *
 * The link's shape (one owner, a genesis of its author alone) is enforced in
 * `signGroupStateLink`. Whether the author may make the change is judged against
 * the state before by `extendGroupState`, which holds it, before it asks for a
 * signature here — the same rule every reader runs (`judgePublicGroupChange`).
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { GroupMember } from "@/data/crypto/v2/canonical";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { serializeGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { GENESIS_PREV_HASH, groupStateHash, signGroupStateLink } from "@/data/crypto/v2/groupState";

export interface AppendGroupStateLinkInput {
  conversationId: string;
  /** Position for the new link. 0 writes genesis. */
  seq: number;
  /** Head of the chain this link extends. Genesis extends nothing. */
  prevStateHash: Uint8Array | null;
  /** The membership AFTER this change, every member with the key we verified. */
  members: ReadonlyArray<GroupMember>;
  /** A vanished owner's proof, carried only by a succession. */
  proof?: Uint8Array | null;
  authorUserId: string;
  nowIso: string;
  /**
   * The membership op this link records: the link waits for it to land
   * (`parent_outbox_id`), so a link never reaches the server before the change
   * it attests. Null for a link that records no op of its own (a re-key, a
   * departure closed by a remaining member, a change signed again).
   */
  parentOutboxId?: string | null;
  /** How many times this change has been signed again (rebaseLostLinkAsThisAccount). */
  rebaseGeneration?: number;
}

/**
 * The payload key for a link's rebase generation. Local to this device: the
 * outbox removes it before the link is sent.
 */
export const REBASE_GENERATION_KEY = "_rebase_generation";

export interface AppendGroupStateLinkDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  outbox: OutboxRepository;
  accountIdentity: AccountIdentityKeyPair;
}

export async function appendGroupStateLink(
  input: AppendGroupStateLinkInput,
  deps: AppendGroupStateLinkDeps,
): Promise<void> {
  await deps.db.runInTransaction(tx => appendGroupStateLinkTx(input, deps, tx));
}

/** The same append, inside a transaction the caller already owns. */
async function appendGroupStateLinkTx(
  input: AppendGroupStateLinkInput,
  deps: Omit<AppendGroupStateLinkDeps, "db">,
  tx: Tx,
): Promise<void> {
  // The server refuses a published genesis; queuing one would only fail later.
  if (input.seq === 0)
    throw new Error("appendGroupStateLink: a genesis rides only in the creation");
  const built = buildGroupStateLink(input, deps.accountIdentity);

  // ENQUEUED, NOT STORED — and that is the difference between this and genesis.
  //
  // A link after genesis claims a POSITION that every other member can also
  // claim, and `(conversation_id, seq)` grants it to exactly one of them. Until
  // the server answers, this device holds a proposal, not a fact. Storing it
  // locally first would let a sender bind keys to a head that lost the race,
  // and the loss would surface as recipients refusing messages for a group that
  // looks, locally, perfectly consistent.
  //
  // Genesis is the one position nobody can contest — the group does not exist
  // until its creator makes it — which is why creation stores its link
  // immediately and carries it INSIDE `conversation.create-group` (see
  // `createGroup`). Same link, different truth conditions.
  await deps.outbox.enqueue(tx, {
    op: "group-state.publish",
    // Keyed on the position, so a retry re-offers the same link rather than
    // racing a second one into a slot that is already taken.
    idempotency_key: groupStateIdempotencyKey(input.conversationId, input.seq),
    // The group's own lane, so waiting for its membership op holds up only
    // this group's queue, not every other group's.
    conversation_id: input.conversationId,
    parent_outbox_id: input.parentOutboxId ?? undefined,
    payload: input.rebaseGeneration
      ? { ...built.wire, [REBASE_GENERATION_KEY]: input.rebaseGeneration }
      : built.wire,
  });
}

/** The two forms one signed link takes: a local row, and the fields a server op carries. */
export interface BuiltGroupStateLink {
  /**
   * The state this link records, as the chain's head will name it once it is
   * the last link — what a key minted for this membership is bound to.
   */
  stateHash: Uint8Array;
  row: {
    conversation_id: string;
    seq: number;
    link_blob: string;
    author_user_id: string;
    author_sig: string;
    created_at: string;
  };
  wire: {
    conversation_id: string;
    seq: number;
    link_blob: string;
    author_sig: string;
    created_at: string;
  };
}

/**
 * Sign one link and return it in both the shapes a caller needs.
 *
 * Pure, and separate from the append so GROUP CREATION can use it: creation
 * stores the row and hands the wire fields to `conversation.create-group`
 * rather than enqueuing a second op for them.
 */
export function buildGroupStateLink(
  input: AppendGroupStateLinkInput,
  accountIdentity: AccountIdentityKeyPair,
): BuiltGroupStateLink {
  if (input.seq === 0 && input.prevStateHash !== null) {
    throw new Error("appendGroupStateLink: genesis extends nothing");
  }
  if (input.seq > 0 && input.prevStateHash === null) {
    throw new Error("appendGroupStateLink: a link after genesis must name the state it extends");
  }

  const fields = {
    suite: CURRENT_SUITE.id,
    conversationId: input.conversationId,
    seq: input.seq,
    prevStateHash: input.prevStateHash ?? GENESIS_PREV_HASH,
    members: input.members,
    proof: input.proof ?? null,
    authorUserId: input.authorUserId,
    createdAt: input.nowIso,
  };
  const signed = signGroupStateLink(fields, accountIdentity);
  const linkBlob = serializeGroupStateLinkBlob(fields);
  const authorSig = toBase64(signed.authorSig);

  return {
    stateHash: groupStateHash(fields),
    row: {
      conversation_id: input.conversationId,
      seq: input.seq,
      link_blob: linkBlob,
      author_user_id: input.authorUserId,
      author_sig: authorSig,
      created_at: input.nowIso,
    },
    wire: {
      conversation_id: input.conversationId,
      seq: input.seq,
      link_blob: linkBlob,
      author_sig: authorSig,
      created_at: input.nowIso,
    },
  };
}

/** The outbox key of the link proposed at `seq` of a group's chain. */
export function groupStateIdempotencyKey(conversationId: string, seq: number): string {
  return `${conversationId}:group-state:${seq}`;
}
