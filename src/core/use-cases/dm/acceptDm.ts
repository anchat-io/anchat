/**
 * Accept a DM request — and the requester's side.
 *
 * The accepting device turns the `contact` record `active` and deposits, through
 * the requester's reply door: a `door.handover` (a contact door from its pool,
 * its call grant for them, its intro door), the `dm.accept` behind it, and its
 * profile grant. The requester's devices merge the doors and can send.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { DomainError } from "@/core/use-cases/messages";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import {
  blockedByRecord,
  readContact,
  requestExpired,
  wireGeneration,
  type ContactBody,
} from "@/infrastructure/delivery/doorKeeper";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { askedConversation, unsentRelationRow } from "@/data/repositories/OutboxRepository";
import {
  acceptWithin,
  DM_CLOSE_OP,
  nowOf,
  peerOfConversation,
  projectDm,
  queueRelationRow,
  type DmAcceptBody,
  type RelationDeps,
} from "./dmRelation";

/** Nothing to accept: no request from them is held as asked. */
export const DM_NOTHING_TO_ACCEPT = "DM_NOTHING_TO_ACCEPT";

export async function acceptDm(
  input: { conversationId: string },
  deps: RelationDeps,
): Promise<void> {
  // An accept hands a door from this device's pool: in the account's first seconds, an empty
  // pool waits for the first doors on their way and the accept runs once more (`withFirstDoors`).
  // MUTATION: run bare — an accept in the first seconds fails `DoorPoolEmptyError`.
  await deps.doors.withFirstDoors(() => acceptWithinTx(input, deps));
}

async function acceptWithinTx(
  input: { conversationId: string },
  deps: RelationDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    const peer = await peerOfConversation(tx, deps.doors, input.conversationId);
    const contact = peer ? await readContact(tx, peer) : null;
    if (
      !peer ||
      !contact ||
      contact.state !== "requested_in" ||
      // Hidden until its requester's tier is judged: nothing to accept yet.
      contact.tier_check === "pending" ||
      contact.conversation_id !== input.conversationId ||
      // Past its thirty days: the requester closed it, or will, on the same
      // `created_at`; an accept now would hold a friendship the requester never sees. The door
      // pass closes it here too.
      // MUTATION: accepted on day 31 — "Waiting for this contact's device" for good.
      requestExpired(contact, deps.doors.wordNow())
    ) {
      throw new DomainError(DM_NOTHING_TO_ACCEPT);
    }
    await acceptWithin(tx, deps, peer, contact);
  });
}

function parseAccept(body: unknown): DmAcceptBody | null {
  const b = body as Partial<DmAcceptBody> | null;
  if (
    !b ||
    typeof b.to_user_id !== "string" ||
    typeof b.conversation_id !== "string" ||
    typeof b.generation !== "number" ||
    !Number.isInteger(b.generation)
  ) {
    return null;
  }
  return b as DmAcceptBody;
}

export type IncomingAcceptOutcome =
  | "activated"
  | "own-copy"
  | "duplicate"
  | "answered-cancelled"
  /** An accept of a request this account replaced by a newer one, answered as a cancel. */
  | "answered-superseded"
  | "dropped-erased"
  | "dropped-not-permitted"
  | "dropped-malformed";

/**
 * Whether `contact` is what this account's own close left of the relation an accept names: the
 * record closed at that conversation and generation, or the co-member record whose close ended
 * that conversation (`closedRecord`, which drops the requester's number with the DM).
 */
function closedHere(contact: ContactBody, body: DmAcceptBody): boolean {
  if (contact.state === "closed") {
    return (
      contact.conversation_id === body.conversation_id &&
      wireGeneration(contact) === body.generation
    );
  }
  return contact.state === "co_member" && contact.ended_conv === body.conversation_id;
}

/**
 * Whether `body` accepts a relation THIS DEVICE replaced by a newer one: a friend QR
 * scanned again while the first request waited (`requestDm` closes it unannounced and asks anew),
 * or a request it cancelled and asked again after. The conversation it names is erased here, and its
 * generation is below this account's own for the peer — the requester's number is this
 * account's own when it asked (`requestWithin`), and every later relation stands above it
 * (`receivedGeneration`). The acceptor holds it `active` and writes to a chat nobody here reads,
 * as an accept that crossed a cancel does (`closedHere`), so it is answered the same way.
 * MUTATION: dropped as erased — the shown side keeps a friendship the scanner never sees, and
 *   every message it sends is lost.
 */
async function supersededHere(
  tx: Tx,
  selfUserId: string,
  contact: ContactBody,
  body: DmAcceptBody,
): Promise<boolean> {
  if (contact.conversation_id === body.conversation_id) return false;
  // MUTATION: the generation not asked — an accept of a NEWER conversation erased by a sibling's
  //   lay is answered with a cancel of a relation this account never replaced.
  if (!(body.generation < contact.generation)) return false;
  if (!(await isConversationClosed(tx, body.conversation_id))) return false;
  // Only the device that ASKED in that conversation answers: its own request
  // row is the mark that it made, and so replaced, that relation. A sibling, or a relation the
  // peer started, answers nothing; the device that asked is reached by the same accept.
  // MUTATION: not asked — any erased conversation of a lower generation is answered with a cancel.
  return askedConversation(tx, selfUserId, body.conversation_id);
}

/**
 * A `dm.accept` opened from our mailbox. Only the party we asked may accept,
 * and only the conversation and generation we asked in (permitted
 * senders): anything else is DM_EVENT_NOT_PERMITTED, dropped. The accept's
 * hand-over is its own event (`door.handover`), merged by the DoorKeeper; it
 * may arrive before or after this one. Activating also queues THIS device's
 * hand-over to the acceptor: the request carried only a reply door.
 *
 * An accept of a request this account already closed (it cancelled, and the accept crossed the
 * cancel or the cancel never reached them) is ANSWERED: the acceptor holds the relation
 * `active` and would write to a conversation erased here, so the cancel is said again, a
 * `dm.close` row with reason `cancelled` (sent as `dm.cancel`, which the acceptor takes for its
 * `active` relation of that conversation and generation, `applyIncomingCancel`). It goes through
 * the door the accept's hand-over brought (merged into the closed record for that purpose,
 * `DoorKeeper.mergeHandover`), the session being answered by then. Never to an account this one
 * blocked: a block is never announced. The pipeline lets an accept through an erased
 * conversation for this (`EVENTS_JUDGED_ON_ERASED`); any other accept of an erased conversation is
 * dropped by name.
 * MUTATION: not answered — the acceptor shows the friendship active and nothing it sends arrives.
 */
export async function applyIncomingAccept(
  e: OpenedControlFields,
  tx: Tx,
  deps: Pick<RelationDeps, "records" | "selfUserId" | "now" | "doors" | "outbox">,
): Promise<IncomingAcceptOutcome> {
  const body = parseAccept(e.body);
  if (!body) {
    logger.warn("dm_event.malformed", { type: "dm.accept" });
    return "dropped-malformed";
  }
  const own = e.sender.userId === deps.selfUserId;
  const peer = own ? body.to_user_id : e.sender.userId;
  if (!own && body.to_user_id !== deps.selfUserId) {
    logger.warn("dm_event.not_permitted", { type: "dm.accept", reason: "not_addressed_to_us" });
    return "dropped-not-permitted";
  }
  const contact = await readContact(tx, peer);
  const answer =
    !own && contact
      ? closedHere(contact, body)
        ? ("answered-cancelled" as const)
        : (await supersededHere(tx, deps.selfUserId, contact, body))
          ? ("answered-superseded" as const)
          : null
      : null;
  if (contact && answer) {
    if (await blockedByRecord(tx, peer)) {
      logger.info("dm_accept.after_close_not_answered", { why: "blocked" });
      return "dropped-not-permitted";
    }
    // Once while one is unsent: the accept's hand-over may have been answered already
    // (`DoorKeeper.mergeHandover`).
    const queued = await unsentRelationRow(tx, {
      userId: deps.selfUserId,
      peerUserId: peer,
      conversationId: body.conversation_id,
      op: DM_CLOSE_OP,
    });
    if (queued === null) {
      await queueRelationRow(tx, deps, DM_CLOSE_OP, peer, {
        to_user_id: peer,
        conversation_id: body.conversation_id,
        generation: body.generation,
        reason: "cancelled",
      });
    }
    logger.info(
      answer === "answered-cancelled"
        ? "dm_accept.after_close_answered"
        : "dm_accept.after_supersede_answered",
      { held_state: contact.state },
    );
    return answer;
  }
  // Past the answer, an erased conversation takes nothing: an own copy would lay it again.
  // MUTATION: not asked — a sibling's accept copy brings back a chat this device erased.
  if (await isConversationClosed(tx, body.conversation_id)) {
    logger.info("dm_accept.conversation_erased", { own });
    return "dropped-erased";
  }
  if (
    !contact ||
    contact.conversation_id !== body.conversation_id ||
    // The generation the relation's events carry: a receiver's record may stand above it.
    wireGeneration(contact) !== body.generation
  ) {
    logger.warn("dm_event.not_permitted", { type: "dm.accept", reason: "no_such_request" });
    return "dropped-not-permitted";
  }
  const at = new Date(nowOf(deps)).toISOString();
  if (own) {
    // Another device of ours accepted: the record says active already (or will,
    // as records sync); the conversation opens here too.
    await projectDm(tx, {
      selfUserId: deps.selfUserId,
      peerUserId: peer,
      conversationId: body.conversation_id,
      state: "active",
      at,
    });
    return "own-copy";
  }
  if (contact.state === "active") {
    // The peer accepted the relation itself (crossed requests: each side accepts the other's
    // ask): it holds it active and waits for no accept of ours, so ours stands confirmed.
    // MUTATION: not confirmed — each side of a crossed pair shows "Waiting for this contact's
    //   device" while its doors last, and re-sends its accept at every door.
    const unconfirmed = contact.accept_unconfirmed;
    if (unconfirmed !== undefined && unconfirmed.cleared_at === undefined) {
      await deps.records.put(
        "contact",
        peer,
        { ...contact, accept_unconfirmed: { ...unconfirmed, cleared_at: deps.doors.wordNow() } },
        tx,
      );
      logger.info("dm_accept.confirmed", { by: "peer_accept" });
    }
    return "duplicate";
  }
  if (contact.state !== "requested_out") {
    logger.warn("dm_event.not_permitted", { type: "dm.accept", reason: `state_${contact.state}` });
    return "dropped-not-permitted";
  }
  // A request's reply door (`reply_door`) is no part of the friendship it became.
  const { reply_door: _asked, ...requested } = contact;
  const active: ContactBody = { ...requested, state: "active", state_at: nowOf(deps) };
  // The accept's hand-over is the acceptor's alone (`acceptWithin`); the
  // requester's goes here, in the activation's own transaction, or the peer
  // never holds its ring key and doors (calls between friends fail one way).
  // `queueHandover` puts the record with the door it hands. The relation's first hand-over:
  // the acceptor judged us by the request's own reads, never proof-forced.
  await deps.doors.queueHandover(tx, peer, active, { firstOfRelation: true });
  await projectDm(tx, {
    selfUserId: deps.selfUserId,
    peerUserId: peer,
    conversationId: body.conversation_id,
    state: "active",
    at,
  });
  return "activated";
}
