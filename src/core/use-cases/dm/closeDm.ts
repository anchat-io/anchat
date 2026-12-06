/**
 * Decline, cancel, delete — and the peer's side.
 *
 * `dm.close { reason }` goes through the peer's door (declining answers through
 * the requester's reply door; cancelling our own request goes through their
 * intro door with our reply door). Locally, in the same transaction: the
 * conversation erased (by its id: every generation has its own), the record
 * `closed`, and the doors we handed them revoked behind the close. A later
 * request is a new generation in a new conversation.
 *
 * The signature is the pinned one: deleting a DIRECT chat from the
 * chat list calls it.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { DomainError } from "@/core/use-cases/messages";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import { readContact, wireGeneration } from "@/infrastructure/delivery/doorKeeper";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import {
  closeWithin,
  closedRecord,
  silenceLeftContact,
  endVerificationOf,
  eraseDm,
  heldDmsWith,
  nowOf,
  peerOfConversation,
  settleRelationRows,
  type CloseReason,
  type DmCloseBody,
  type RelationDeps,
} from "./dmRelation";

export const DM_NOT_A_RELATION = "DM_NOT_A_RELATION";

/** Which reasons fit which state: one can only decline what was asked of it, cancel what it asked. */
const REASON_FITS: Record<CloseReason, ReadonlyArray<string>> = {
  declined: ["requested_in"],
  cancelled: ["requested_out"],
  deleted: ["active", "requested_in", "requested_out"],
};

export async function closeDm(
  input: { conversationId: string; reason: CloseReason },
  deps: RelationDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    const peer = await peerOfConversation(tx, deps.doors, input.conversationId);
    const contact = peer ? await readContact(tx, peer) : null;
    if (!peer || !contact || contact.conversation_id !== input.conversationId) {
      // A DM no record names is no relation: nothing to tell anyone, and the chat goes from
      // this device. Only a DIRECT conversation this device still holds.
      if (await eraseOrphanDm(tx, deps, input.conversationId)) return;
      throw new DomainError(DM_NOT_A_RELATION);
    }
    if (contact.state === "closed") return;
    if (!REASON_FITS[input.reason].includes(contact.state)) {
      throw new DomainError(
        `DM_CLOSE_${input.reason.toUpperCase()}_NOT_IN_${contact.state.toUpperCase()}`,
      );
    }
    await closeWithin(tx, deps, peer, contact, input.reason, { announce: true });
  });
}

/**
 * Erase a DIRECT conversation this device holds that no contact record names: a chat
 * left behind by a relation replaced before the replacement erased what it replaced (a peer that
 * started over while `active` kept the old chat beside the new one). It is no
 * relation, so no close is said and no door is revoked; the chat is erased as a close erases it.
 * False when it is not proven replaced (below), or there is no such DM here: the caller refuses
 * by name.
 * MUTATION: refused DM_NOT_A_RELATION — a duplicate friend can never be removed.
 */
async function eraseOrphanDm(
  tx: Tx,
  deps: Pick<RelationDeps, "selfUserId">,
  conversationId: string,
): Promise<boolean> {
  const dm = await tx.get<{ conversation_id: string; created_at: string }>(
    `SELECT conversation_id, created_at FROM conversations
      WHERE conversation_id = ? AND conversation_type = 'DIRECT'`,
    [conversationId],
  );
  if (!dm || (await isConversationClosed(tx, conversationId))) return false;
  const peer = await tx.get<{ user_id: string }>(
    `SELECT user_id FROM conversation_participants WHERE conversation_id = ? AND user_id != ?`,
    [conversationId, deps.selfUserId],
  );
  // Orphaned only when it is PROVEN replaced: a record of the peer names another
  // relation, and this chat is older than it (`layDmFromRecord`'s rule). A chat laid from a
  // sibling's own copy before that sibling's record arrived names no record YET: it is a live
  // relation on its way, and erasing it would end it here for good. Refused by name then.
  // MUTATION: erased with no record — the newest friendship, laid ahead of its record, is lost.
  const record = peer ? await readContact(tx, peer.user_id) : null;
  if (!peer || !record || record.conversation_id === conversationId) {
    logger.info("dm_close.orphan_unproven", { has_record: record !== null });
    return false;
  }
  const named = await tx.get<{ created_at: string }>(
    `SELECT created_at FROM conversations WHERE conversation_id = ?`,
    [record.conversation_id],
  );
  const since = Date.parse(named?.created_at ?? new Date(record.state_at).toISOString());
  // MUTATION: the time not asked — a newer chat than the record's relation is erased.
  if (!(Date.parse(dm.created_at) < since)) {
    logger.info("dm_close.orphan_unproven", { has_record: true, newer: true });
    return false;
  }
  // The rows this device still had to send for it go with it (one rule, `settleRelationRows`);
  // its hand-overs are not told apart from the current relation's, so they stay.
  await settleRelationRows(tx, deps, {
    peerUserId: peer.user_id,
    conversationId,
    handovers: false,
    end: "closed_here",
  });
  await eraseDm(tx, { selfUserId: deps.selfUserId, conversationId, reason: "deleted" });
  logger.info("dm_close.orphan_erased", {});
  return true;
}

/**
 * Block a request (the requests screen's "Block"): the relation is closed and
 * erased like a decline, but nothing is said to them — a block is never
 * announced. The caller blocks the person with `blockPerson`.
 */
export async function closeDmSilently(
  input: { conversationId: string },
  deps: RelationDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    const peer = await peerOfConversation(tx, deps.doors, input.conversationId);
    const contact = peer ? await readContact(tx, peer) : null;
    if (!peer || !contact || contact.conversation_id !== input.conversationId) {
      throw new DomainError(DM_NOT_A_RELATION);
    }
    if (contact.state === "closed") return;
    await closeWithin(tx, deps, peer, contact, "declined", { announce: false });
  });
}

function parseClose(body: unknown): DmCloseBody | null {
  const b = body as Partial<DmCloseBody> | null;
  if (
    !b ||
    typeof b.to_user_id !== "string" ||
    typeof b.conversation_id !== "string" ||
    typeof b.generation !== "number" ||
    !(b.reason === "declined" || b.reason === "cancelled" || b.reason === "deleted")
  ) {
    return null;
  }
  return b as DmCloseBody;
}

export type IncomingCloseOutcome =
  | "closed"
  | "own-copy"
  | "already-closed"
  | "settled-erased"
  | "dropped-not-permitted"
  | "dropped-malformed";

/**
 * A `dm.close` opened from our mailbox: either party may close. The
 * conversation is erased here as the peer erased it, and the doors we handed
 * them are revoked (they are no longer a contact). Our own copy erases the
 * conversation on this device; the record is already `closed`.
 */
export async function applyIncomingClose(
  e: OpenedControlFields,
  tx: Tx,
  deps: RelationDeps,
): Promise<IncomingCloseOutcome> {
  const body = parseClose(e.body);
  if (!body) {
    logger.warn("dm_event.malformed", { type: "dm.close" });
    return "dropped-malformed";
  }
  const own = e.sender.userId === deps.selfUserId;
  const peer = own ? body.to_user_id : e.sender.userId;
  if (!own && body.to_user_id !== deps.selfUserId) {
    logger.warn("dm_event.not_permitted", { type: "dm.close", reason: "not_addressed_to_us" });
    return "dropped-not-permitted";
  }
  const contact = await readContact(tx, peer);
  if (
    contact &&
    contact.conversation_id !== body.conversation_id &&
    (contact.state === "closed" || contact.state === "co_member")
  ) {
    // The relation already ended on this account's record — a sibling laid the close first, as
    // a co-member record names no conversation: the close is settled, not refused.
    // A DM of the peer's this device still holds under that id is erased as the close says.
    // MUTATION: refused `no_such_conversation` — the sibling keeps the chat the peer deleted.
    await settleRelationRows(tx, deps, {
      peerUserId: peer,
      conversationId: body.conversation_id,
      handovers: false,
      end: own ? "own_close_copy" : "peer_closed",
    });
    const dm = (await heldDmsWith(tx, deps.selfUserId, peer)).find(
      d => d.conversation_id === body.conversation_id,
    );
    if (!dm) return "already-closed";
    await eraseDm(tx, {
      selfUserId: deps.selfUserId,
      conversationId: body.conversation_id,
      reason: body.reason,
    });
    if (!own) await endVerificationOf(tx, deps, peer);
    return "settled-erased";
  }
  if (!contact || contact.conversation_id !== body.conversation_id) {
    logger.warn("dm_event.not_permitted", { type: "dm.close", reason: "no_such_conversation" });
    return "dropped-not-permitted";
  }
  if (own) {
    // A sibling closed it. Its own copy can arrive before its record: the chat is erased here
    // NOW, so the record moves with it in this transaction, as the sibling's close moved it
    // (`closedRecord`, the same end; the merge holds the end over every copy of the DM). Erasing
    // the chat of a record still `active` left the two disagreeing for as long as the sibling's
    // record took — for good when it never came (a friend this phone could not see,
    // and a scan answered "already friends"). The doors were revoked by the sibling.
    // MUTATION: the record not moved — the chat is erased under an `active` record.
    const ended =
      contact.state === "closed" || contact.state === "co_member"
        ? null
        : closedRecord(peer, contact, nowOf(deps));
    if (ended) await deps.records.put("contact", peer, ended.next, tx);
    // What THIS device still had to send for it goes too, its hand-overs with them
    // when the doors were revoked (not a co-member's).
    await settleRelationRows(tx, deps, {
      peerUserId: peer,
      conversationId: body.conversation_id,
      handovers: ended ? !ended.keepsDoors : contact.state === "closed",
      end: "own_close_copy",
    });
    await eraseDm(tx, {
      selfUserId: deps.selfUserId,
      conversationId: body.conversation_id,
      reason: body.reason,
    });
    return "own-copy";
  }
  if (contact.state === "closed") return "already-closed";
  const { next, keepsDoors } = closedRecord(peer, contact, nowOf(deps));
  // The peer ended it: what this device still had to send for it goes with it.
  await settleRelationRows(tx, deps, {
    peerUserId: peer,
    conversationId: body.conversation_id,
    handovers: !keepsDoors,
    end: "peer_closed",
  });
  await deps.records.put("contact", peer, next, tx);
  // The peer's own close moves it off `active` too.
  await silenceLeftContact(tx, deps, contact, keepsDoors);
  await eraseDm(tx, {
    selfUserId: deps.selfUserId,
    conversationId: body.conversation_id,
    reason: body.reason,
  });
  await endVerificationOf(tx, deps, peer);
  if (!keepsDoors) await deps.doors.queueRevokeHandedTo(tx, contact);
  return "closed";
}

export type IncomingCancelOutcome = IncomingCloseOutcome;

/**
 * A `dm.cancel` opened from our mailbox: the requester's close of its own
 * request, which comes through the door the request came through (a `0x05` through our intro
 * door or the friend QR it scanned), or through a contact door when it holds one. A stranger's
 * door carries nothing a contact's checks would see, so the cancel is taken ONLY for the relation
 * it names as this account holds it from that sender: the same conversation and the generation
 * the relation's events carry (`wireGeneration`), held `requested_in` (the request, hidden behind
 * its tier check or not), or `active` (this account accepted while the cancel was on its way:
 * the requester dropped the accept, and holding `active` alone would have this account write to
 * a relation nobody reads). It is then the close it is: the record closed, the request erased
 * with its notification (`eraseDm`), the doors of an accept revoked. Our own copy erases the
 * conversation on this device, as a close's does. Anything else is dropped by name.
 * MUTATION: any state taken — a stranger's door closes a friendship it never asked for.
 * MUTATION: `active` refused — an accept that crossed the cancel leaves the acceptor writing to a
 *   relation the requester erased.
 */
export async function applyIncomingCancel(
  e: OpenedControlFields,
  tx: Tx,
  deps: RelationDeps,
): Promise<IncomingCancelOutcome> {
  const body = parseClose(e.body);
  if (!body || body.reason !== "cancelled") {
    logger.warn("dm_event.malformed", { type: "dm.cancel" });
    return "dropped-malformed";
  }
  if (e.sender.userId === deps.selfUserId) return applyIncomingClose(e, tx, deps);
  if (body.to_user_id !== deps.selfUserId) {
    logger.warn("dm_event.not_permitted", { type: "dm.cancel", reason: "not_addressed_to_us" });
    return "dropped-not-permitted";
  }
  const contact = await readContact(tx, e.sender.userId);
  if (!contact || contact.conversation_id !== body.conversation_id) {
    logger.warn("dm_event.not_permitted", { type: "dm.cancel", reason: "no_such_request" });
    return "dropped-not-permitted";
  }
  if (contact.state === "closed") return "already-closed";
  // MUTATION: the generation not asked — a cancel of an earlier request closes the one held now.
  if (wireGeneration(contact) !== body.generation) {
    logger.warn("dm_event.not_permitted", { type: "dm.cancel", reason: "other_generation" });
    return "dropped-not-permitted";
  }
  if (contact.state !== "requested_in" && contact.state !== "active") {
    logger.warn("dm_event.not_permitted", { type: "dm.cancel", reason: `state_${contact.state}` });
    return "dropped-not-permitted";
  }
  return applyIncomingClose(e, tx, deps);
}
