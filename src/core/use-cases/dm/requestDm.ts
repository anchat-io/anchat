/**
 * Ask someone for a DM — and the receiving side.
 *
 * The requester found the peer by a private lookup or a friend QR and holds a door into their mailboxes: the intro door from the sealed
 * intro record, or the QR's door. Locally-first, in ONE transaction:
 *
 *   - the `contact` record `requested_out`, a new generation with a new
 *     conversation id, the door we were given, and a REPLY DOOR from
 *     this device's pool named as handed to them;
 *   - the local DIRECT conversation (PENDING_ACCEPTANCE, the peer PENDING);
 *   - the `dm.request` row, and our profile grant behind it (the request shows
 *     who is asking: "I asked them").
 *
 * The scheduler deposits it later as kind `0x05` through the door we hold: the
 * peer's device reads our roster through the reply door before it opens the
 * handshake. The server learns that someone deposited into the peer's
 * mailbox through an intro door — never who.
 *
 * No message is sent before the accept (`sendMessage.ts` rule, unchanged).
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { DomainError } from "@/core/use-cases/messages";
import { generateUUID } from "@/shared/uuid";
import { anyTierMayRequest, canSendContactRequestTo } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { AccountIdentityRef } from "@/data/crypto/v2/safetyNumber";
import { recordVerificationWithin } from "@/core/use-cases/peerTrust/verifyPeer";
import {
  checkScannerFingerprint,
  readFriendQrFingerprint,
} from "@/core/use-cases/friends/verifyFriendQr";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import {
  emitDoorsChanged,
  isHandedDoor,
  mergeDoorsFromPeer,
  newContact,
  receivedGeneration,
  handedEntry,
  projectHandedDoor,
  readContact,
  scannedQrOf,
  wireGeneration,
  type ContactBody,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import {
  acceptWithin,
  closedRecord,
  closeWithin,
  DM_REQUEST_OP,
  eraseDm,
  heldDmsWith,
  nowOf,
  projectDm,
  queueRelationRow,
  reanswerWithin,
  settleRelationRows,
  silenceLeftContact,
  type DmRequestBody,
  type RelationDeps,
} from "./dmRelation";

/** How the requester reaches the peer: their intro door (lookup) or their QR door. */
export type RequestDoor =
  /**
   * `peerTier`: the found account's tier as the lookup's intro door stated it,
   * null when it could not say. The contact rule is judged on it before anything is queued.
   */
  | { via: "intro"; door: HandedDoor; peerTier: Tier | null }
  /** `issuerDevice`: the device that shows the QR (its door dies with it). */
  | {
      via: "qr";
      door: HandedDoor;
      issuerDevice: string;
      friendSecret: string;
      /**
       * The scanner's own fingerprint, base64url: sent only when its check of the
       * code matched, so the showing side can verify the scanner in turn.
       */
      friendFp?: string;
    };

/** A `dm.request` body as a friend QR's scan makes it: `friend_fp` beside `friend_secret`. */
export interface FriendRequestBody extends DmRequestBody {
  friend_fp?: string;
}

export interface RequestDmDeps extends RelationDeps {
  /** Whether this account blocked `peerUserId` (the `block` record's projection). */
  isBlocked(tx: Tx, peerUserId: string): Promise<boolean>;
  /**
   * This account's tier as the device holds it, read through `tx` (`tierWithin`); null when it
   * is not known here (no own users row). Never FREE for unknown.
   */
  ownTier(tx: Tx): Promise<Tier | null>;
  /**
   * The account's profile publish a NEW request waits behind while the account has no profile on
   * the server (`ownPublishToFollow`), or null. The request shows who is asking: sent first, the
   * person asked reads nobody.
   */
  ownPublishToFollow?(tx: Tx): Promise<string | null>;
}

/** Already a contact: there is nothing to ask. */
export const DM_ALREADY_CONTACT = "DM_ALREADY_CONTACT";

/**
 * The contact rule (`contactRequestTiers.json`) refuses this request: this account's tier may
 * not ask the found account's. Refused before anything is queued, on every path
 * that asks through an intro door — the search row refuses it earlier, the profile and the
 * compose screen reach here. A friend QR crosses the rule on purpose.
 */
export const DM_REQUEST_TIER_GATE = "DM_REQUEST_TIER_GATE";

/**
 * The rule cannot be judged: the lookup could not say the found account's tier, or this
 * account's own tier is not known on this device. Refused by name and retryable — never a
 * request queued that the other side may drop in silence.
 */
export const DM_REQUEST_TIER_UNKNOWN = "DM_REQUEST_TIER_UNKNOWN";

/**
 * Ask `peerUserId`. Returns the conversation the request lives in: a new one,
 * the one already asked (asking twice asks once), or — when they asked us
 * first — theirs, accepted (a request to someone who is asking you is an accept).
 * A new request names its `dm.request` outbox row (`requestOutboxId`): the
 * friend QR's screen follows it until it has left this phone
 * (`dm_request_settled`).
 */
export type RequestDmResult =
  | { conversationId: string; outcome: "requested"; requestOutboxId: string }
  | { conversationId: string; outcome: "already-requested" | "accepted" };

/**
 * The account holds the relation `active` and this device holds no chat of it: its
 * conversation was erased here, and an erased conversation id is final. Refused by name, never
 * as "already friends": the person is asked whether to start over (`startOver: true`), which
 * ends the friendship on every device of the account and asks again.
 */
export const DM_ACTIVE_NOT_HELD = "DM_ACTIVE_NOT_HELD";

export async function requestDm(
  input: {
    peerUserId: string;
    door: RequestDoor;
    /** Confirmed by the person: end an `active` relation this phone cannot show, and ask anew. */
    startOver?: boolean;
  },
  deps: RequestDmDeps,
): Promise<RequestDmResult> {
  if (input.peerUserId === deps.selfUserId) throw new DomainError("CANNOT_REQUEST_SELF");
  if (!isHandedDoor(input.door.door)) throw new DomainError("DM_REQUEST_DOOR_MALFORMED");
  // A request hands a reply door from this device's pool. In the account's first seconds its
  // first doors may still be on their way: a take that finds the pool empty then waits for
  // them, outside the transaction, and the request runs once more (`withFirstDoors`).
  // MUTATION: run bare — a request in the first seconds fails `DoorPoolEmptyError`.
  return deps.doors.withFirstDoors(() => requestInTransaction(input, deps));
}

async function requestInTransaction(
  input: Parameters<typeof requestDm>[0],
  deps: RequestDmDeps,
): Promise<RequestDmResult> {
  return deps.db.runInTransaction(async tx => {
    if (await deps.isBlocked(tx, input.peerUserId)) throw new DomainError("BLOCKED_BY_YOU");
    let held = await readContact(tx, input.peerUserId);
    if (held?.state === "active") {
      if (await activeHeldHere(tx, deps.selfUserId, input.peerUserId, held)) {
        throw new DomainError(DM_ALREADY_CONTACT);
      }
      // The account holds the relation `active` and this device holds no chat of it:
      // its conversation was erased here, and an erased conversation id is final (`eraseDm`), so
      // this relation can never be shown or written to from this phone. A sibling may still hold
      // it, so ending it is the person's call: refused by name until they confirm.
      // MUTATION: started over unasked — a friendship a sibling shows ends on every device.
      if (input.startOver !== true) {
        logger.info("dm_request.active_not_held", { gen: held.generation });
        throw new DomainError(DM_ACTIVE_NOT_HELD);
      }
      // Confirmed: asking again is the way back, as a peer that lost its records does. The
      // relation is closed unannounced — its doors revoked, its unsent rows settled — and a new
      // generation asks in a new conversation. The peer takes it as a start-over
      // (`applyIncomingRequest`, `while_active`: its old chat is erased, a friend QR's request
      // accepted at once); every sibling follows the closed record, then the new one.
      // MUTATION: DM_ALREADY_CONTACT — the person cannot see the friend and can never add them
      //   again (seen on an iPhone).
      logger.warn("dm_request.active_not_held_started_over", { gen: held.generation });
      await closeWithin(tx, deps, input.peerUserId, held, "deleted", { announce: false });
      held = await readContact(tx, input.peerUserId);
    }
    if (held?.state === "requested_out") {
      if (!supersedes(input.door, held)) {
        return { conversationId: held.conversation_id, outcome: "already-requested" as const };
      }
      // A friend QR scanned while an earlier request of ours waits unanswered
      // starts over through the code just scanned: the earlier
      // request is closed as a cancel closes it, its doors revoked (a
      // co-member's kept, `closedRecord`), and the scan asks anew, accepted at
      // once by the phone that shows the code. Not announced: the earlier ask
      // was never answered, and a `dm.close` racing the new request could end
      // the friendship it makes; the phone that holds it as a request replaces
      // it with the new one (`applyIncomingRequest`).
      // MUTATION: the earlier request kept — a request the other phone never got
      // leaves the scanner unable to ask again, for good.
      await closeWithin(tx, deps, input.peerUserId, held, "cancelled", { announce: false });
      logger.info("dm_request.superseded_by_scan", {});
      held = await readContact(tx, input.peerUserId);
    }
    if (held?.state === "requested_in") {
      await acceptWithin(tx, deps, input.peerUserId, held);
      return { conversationId: held.conversation_id, outcome: "accepted" as const };
    }
    // Judged only for a NEW ask through an intro door: answering their request and a scan of
    // their code (consent in person) are not asks the rule is about.
    // MUTATION: not judged — a Free account asks a Premium one from its profile, and the
    //   request is queued for the recipient to drop in silence.
    if (input.door.via === "intro") await requireContactTier(tx, deps, input.door.peerTier);
    const { conversationId, requestOutboxId } = await requestWithin(
      tx,
      deps,
      input.peerUserId,
      input.door,
      held,
    );
    return { conversationId, outcome: "requested" as const, requestOutboxId };
  });
}

/**
 * The contact rule for a new ask through an intro door: the found account's tier
 * as the lookup stated it, against this account's own. Either one unknown refuses by name: the
 * rule cannot be judged, and a request it would refuse must never be queued on a guess.
 */
async function requireContactTier(
  tx: Tx,
  deps: RequestDmDeps,
  peerTier: Tier | null,
): Promise<void> {
  const own = await deps.ownTier(tx);
  // MUTATION: an unknown tier read as FREE (or as allowed) — a request queued on a guess.
  if (own === null || peerTier === null) {
    logger.info("dm_request.tier_unknown", {
      own_known: own !== null,
      peer_known: peerTier !== null,
    });
    throw new DomainError(DM_REQUEST_TIER_UNKNOWN);
  }
  if (!canSendContactRequestTo(own, peerTier)) {
    logger.info("dm_request.tier_refused", { own_tier: own, peer_tier: peerTier });
    throw new DomainError(DM_REQUEST_TIER_GATE);
  }
}

/**
 * Whether the `active` relation `held` is one this device can show: its conversation laid here
 * and not erased (`heldDmsWith`).
 */
async function activeHeldHere(
  tx: Tx,
  selfUserId: string,
  peerUserId: string,
  held: ContactBody,
): Promise<boolean> {
  const dms = await heldDmsWith(tx, selfUserId, peerUserId);
  return dms.some(d => d.conversation_id === held.conversation_id);
}

/**
 * Whether a request through `door` starts over an unanswered one (`held`): a
 * friend QR's scan does, unless it is the very code that earlier request went
 * through (the same ask, still on its way — a second request through it would
 * race the first). A lookup's ask never does: asking twice asks once.
 */
function supersedes(door: RequestDoor, held: ContactBody): boolean {
  return door.via === "qr" && held.scanned_qr !== door.door.door_id;
}

async function requestWithin(
  tx: Tx,
  deps: RelationDeps & Pick<RequestDmDeps, "ownPublishToFollow">,
  peerUserId: string,
  door: RequestDoor,
  previous: ContactBody | null,
): Promise<{ conversationId: string; requestOutboxId: string }> {
  const at = nowOf(deps);
  const askedAt = deps.doors.wordNow();
  const conversationId = generateUUID();
  const [reply] = await deps.doors.takeFromPool(tx, 1);
  const base = newContact({
    conversationId,
    generation: (previous?.generation ?? 0) + 1,
    state: "requested_out",
    at,
    previous,
  });
  const asked: ContactBody = {
    ...base,
    // The intro door is the peer's way in for strangers; the QR door is a door
    // of theirs handed to whoever scans — ours, here, until they answer.
    // The door's three fields alone: whatever else the caller's copy carries (the owner's own
    // record names its minting device) is no part of a contact's view of it.
    ...(door.via === "intro"
      ? {
          peer_intro: {
            door_id: door.door.door_id,
            token: door.door.token,
            expires_min: door.door.expires_min,
          },
        }
      : {}),
    // A scan is the whole ask: no list of requests shows it (`scannedRequests`).
    ...(door.via === "qr" ? { scanned_qr: door.door.door_id } : {}),
    doors_from_peer:
      door.via === "qr"
        ? [
            ...base.doors_from_peer,
            { ...door.door, issuer_device: door.issuerDevice, received_at: at },
          ]
        : base.doors_from_peer,
    // A co-member's doors handed stay in the record (`newContact` carries them).
    doors_to_peer: [...base.doors_to_peer, handedEntry(reply, deps.doors.deviceId, at, base)],
  };
  // The peer's handle and key kept with the request: once their intro door
  // runs out, a re-ask finds them by these (`DoorKeeper.reaskUnansweredRequests`).
  // MUTATION: not kept — a requester recovered before the primary's pass, past the intro door's
  //   week, has no way to ask again.
  const contact = await deps.doors.withContactIdentities(tx, peerUserId, {
    ...asked,
    // When it was asked, on the SERVER's clock: sent as `created_at`, it is
    // what the thirty days count from on both sides; and the reply door THIS request hands.
    // MUTATION: the device clock — a phone a month ahead sends a request its peer reads as
    //   expired, and closes its own at once.
    asked_at: askedAt,
    reply_door: { door_id: reply.door_id, at: askedAt },
  });
  await deps.records.put("contact", peerUserId, contact, tx);
  await projectHandedDoor(tx, reply.door_id, peerUserId);
  await deps.doors.queuePresenceFlagsFor(tx, [
    { doorId: reply.door_id, show: await deps.doors.showsPresenceTo(tx, contact) },
  ]);
  const body: FriendRequestBody = {
    to_user_id: peerUserId,
    conversation_id: conversationId,
    generation: contact.generation,
    created_at: new Date(askedAt).toISOString(),
    reply_door: { door_id: reply.door_id, token: reply.token, expires_min: reply.expires_min },
    ...(door.via === "qr" ? { friend_secret: door.friendSecret } : {}),
    ...(door.via === "qr" && door.friendFp !== undefined ? { friend_fp: door.friendFp } : {}),
  };
  // Behind the account's first publish while the server holds no profile of it: the request
  // reaches the person with a name to read. A refused publish ends the request with it
  // (PARENT_FAILED: closed as a refused request is).
  // MUTATION: no parent — the request lands first and the person asked reads nobody.
  const parent = (await deps.ownPublishToFollow?.(tx)) ?? null;
  const request = await queueRelationRow(
    tx,
    deps,
    DM_REQUEST_OP,
    peerUserId,
    body,
    parent ? { parentOutboxId: parent } : {},
  );
  await projectDm(tx, {
    selfUserId: deps.selfUserId,
    peerUserId,
    conversationId,
    state: "requested_out",
    at: body.created_at,
  });
  // After the conversation is laid in: the grant's tier is the one it gives.
  await deps.queueProfileGrant(tx, peerUserId, request);
  return { conversationId, requestOutboxId: request };
}

// --------------------------------------------------------------------------
// Receiving a request

export interface IncomingRequestDeps extends RequestDmDeps {
  /** The pinned identity a scanner's fingerprint is compared with. */
  peerTrust: Pick<
    PeerTrustRepository,
    "findAccountIdentity" | "findRoster" | "recordVerification" | "endVerification"
  >;
  /**
   * Recording a friend QR scanner as verified, IN the transaction that applied the
   * request: this account's own identity read under that `tx`, and
   * the time the attestation carries.
   */
  friendVerification: {
    selfIdentity(tx: Tx): Promise<AccountIdentityRef | null>;
    nowIso(): string;
  };
}

/**
 * `created_at` is the sender's word and lands in the conversation's and the stub
 * user's timestamps, so it is read like a position: an ISO time, and not
 * after the minute the server accepted the deposit plus that minute plus the
 * window a sealed deposit may wait. An earlier one is accepted (a request sent
 * late keeps the time its author gave it).
 */
function createdAtRefusal(
  createdAt: string,
  depositedMin: number,
): "created-at-invalid" | "created-at-ahead" | null {
  const ms = Date.parse(createdAt);
  // Round-trips: the one spelling `requestWithin` writes, so "2026-02-30" or a
  // bare number the parser would bend into a date is not one.
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== createdAt) return "created-at-invalid";
  return ms > depositedMin * 60_000 + 60_000 + ACCEPT_WINDOW_MS ? "created-at-ahead" : null;
}

function parseRequest(body: unknown): FriendRequestBody | null {
  const b = body as Partial<FriendRequestBody> | null;
  if (
    !b ||
    typeof b.to_user_id !== "string" ||
    typeof b.conversation_id !== "string" ||
    b.conversation_id === "" ||
    typeof b.generation !== "number" ||
    !Number.isInteger(b.generation) ||
    b.generation < 1 ||
    typeof b.created_at !== "string" ||
    !isHandedDoor(b.reply_door) ||
    (b.friend_secret !== undefined && typeof b.friend_secret !== "string") ||
    // A fingerprint that is not one fingerprint is a malformed request, never
    // "unverified": the sender claimed an identity and named none.
    (b.friend_fp !== undefined &&
      (typeof b.friend_fp !== "string" || readFriendQrFingerprint(b.friend_fp) === null))
  ) {
    return null;
  }
  return b as FriendRequestBody;
}

export type IncomingRequestOutcome =
  | "requested-in"
  /** A re-ask of the request held (its reply door died): the new door taken, nothing else. */
  | "reask-door-taken"
  /** A re-ask of a request this account accepted: accepted again through the new door. */
  | "reask-answered"
  /** Held hidden until the requester's tier is judged (`judgeRequestTiers`). */
  | "awaiting-tier"
  | "auto-accepted"
  | "crossed-kept-ours"
  | "crossed-took-theirs"
  | "duplicate"
  | "own-copy"
  | "dropped-blocked"
  | "dropped-malformed"
  | "dropped-created-at-invalid"
  | "dropped-created-at-ahead"
  | "dropped-not-addressed"
  /** Made before the `active` relation it would replace: a late copy, not a start-over. */
  | "dropped-stale"
  /** A re-ask of a relation this account closed: nothing said. */
  | "dropped-closed";

/** Whether `body` asks again a relation this account closed: its record, or the co-member one its close left. */
function reasksClosedRelation(held: ContactBody, body: FriendRequestBody): boolean {
  if (held.state === "closed") {
    return (
      held.conversation_id === body.conversation_id && wireGeneration(held) === body.generation
    );
  }
  return held.state === "co_member" && held.ended_conv === body.conversation_id;
}

/**
 * A `dm.request` opened from our mailbox, inside the pipeline's transaction.
 *
 * - From someone this account blocked: dropped after opening (the certificate
 *   names them), acked, nothing said.
 * - A crossed request (we asked them too): treated as an accept; the
 *   conversation with the lower id survives on both sides, the other is wiped
 *   locally, and this device accepts the survivor — both converge with no server.
 * - A friend QR's request whose secret this device drew: accepted at once and
 *   the QR's door revoked (one-shot).
 * - Our own copy (another device of ours asked): the projection follows.
 * - The contact rule, on this side: a request through a friend QR door (the server's
 *   word, `e.doorKind`) or to an account every tier may ask is a request at once; any other is
 *   laid HIDDEN (`tier_check: "pending"`, no conversation) and judged after the commit on the
 *   requester's verified tier certificate (`judgeRequestTiers`).
 */
export async function applyIncomingRequest(
  e: OpenedControlFields,
  tx: Tx,
  deps: IncomingRequestDeps,
): Promise<IncomingRequestOutcome> {
  const body = parseRequest(e.body);
  if (!body) {
    logger.warn("dm_event.malformed", { type: "dm.request" });
    return "dropped-malformed";
  }
  // MUTATION: `created_at` taken as sent — a request dated years ahead pins the
  // conversation's and the stub user's `updated_at` there for good.
  const refusal = createdAtRefusal(body.created_at, e.depositedMin);
  if (refusal) {
    logger.warn("dm_event.malformed", { type: "dm.request", reason: refusal });
    return refusal === "created-at-invalid"
      ? "dropped-created-at-invalid"
      : "dropped-created-at-ahead";
  }
  if (e.sender.userId === deps.selfUserId) {
    // Our own copy: the record already says requested_out (records sync); the
    // conversation is drawn on this device too.
    await projectDm(tx, {
      selfUserId: deps.selfUserId,
      peerUserId: body.to_user_id,
      conversationId: body.conversation_id,
      state: "requested_out",
      at: body.created_at,
    });
    return "own-copy";
  }
  if (body.to_user_id !== deps.selfUserId) {
    logger.warn("dm_event.not_permitted", { type: "dm.request", reason: "not_addressed_to_us" });
    return "dropped-not-addressed";
  }
  const peer = e.sender.userId;
  if (await deps.isBlocked(tx, peer)) {
    logger.info("dm_event.dropped_blocked", { type: "dm.request" });
    return "dropped-blocked";
  }
  const at = nowOf(deps);
  // Stamped as received now: the newest door held is the one named and asked first.
  const reply = { ...body.reply_door, issuer_device: e.sender.deviceId, received_at: at };
  const held = await readContact(tx, peer);

  // A re-ask of a relation this account closed (a decline, a block's close, a delete; or the
  // co-member record such a close left): silent, as every close is. The pipeline
  // drops a deposit into the erased conversation before it gets here; said here too, so the
  // applier never lays a closed relation's conversation again.
  // MUTATION: not asked — a declined requester's re-ask lays the request it declined again.
  if (held && reasksClosedRelation(held, body)) {
    logger.info("dm_request.reask_after_close", { held_state: held.state });
    return "dropped-closed";
  }
  // A RE-ASK: the same relation asked again because its reply door died
  // before our answer was read (the requester's device was Forgotten and the account recovered,
  // or the door's week ran out; `DoorKeeper.reaskUnansweredRequests`). Told from a new ask by its
  // conversation and wire generation, and from a second delivery of the same ask by its reply
  // door: one this record does not hold. Answered by what this account holds, BEFORE any rule
  // that reads a request to a friendship as a late copy or a start-over (that one erases the
  // chat): a request still held takes the new door; a friendship accepts again. A close erased
  // the conversation (the pipeline drops it by name) and a block dropped it above: both silent.
  if (
    held &&
    held.conversation_id === body.conversation_id &&
    wireGeneration(held) === body.generation &&
    // A friendship whose accept the requester CONFIRMED (its activation named our door, or it
    // accepted itself) is answered nothing: a re-ask arriving now is a late copy, a duplicate.
    // One whose accept was never confirmed — or accepted before the confirmation existed
    // (absent) — is answered: a re-ask comes only from a requester still waiting for it.
    // MUTATION: answered whatever the confirmation says — a late re-ask re-sends an accept the
    //   requester already took.
    (held.state === "requested_in" ||
      (held.state === "active" && held.accept_unconfirmed?.cleared_at === undefined)) &&
    !held.doors_from_peer.some(d => d.door_id === reply.door_id)
  ) {
    // The new door is merged first in line (`mergeDoorsFromPeer`: the arriving door ranks
    // first and is asked first), the dead one keeps no slot ahead of it.
    const asked: ContactBody = {
      ...held,
      doors_from_peer: mergeDoorsFromPeer(
        held.doors_from_peer,
        [reply],
        Math.floor(at / 60_000),
        scannedQrOf(held),
      ),
    };
    if (held.state === "requested_in") {
      // MUTATION: put without the new door — our answer goes to the dead door again.
      await deps.records.put("contact", peer, asked, tx);
      emitDoorsChanged(tx, peer);
      logger.info("dm_request.reask_door_taken", { hidden: held.tier_check === "pending" });
      return "reask-door-taken";
    }
    // MUTATION: `return "duplicate"` — the requester never gets the accept, and every message
    //   here waits for a door for good.
    await reanswerWithin(tx, deps, peer, asked);
    // A door of theirs stored: what waited on their doors (AWAITING_DOOR) goes now.
    emitDoorsChanged(tx, peer);
    logger.info("dm_request.reask_answered", {});
    return "reask-answered";
  }

  if (held && held.conversation_id === body.conversation_id && held.state !== "closed") {
    return "duplicate";
  }

  if (held?.state === "requested_out") {
    // Crossed requests.
    if (held.conversation_id < body.conversation_id) {
      const kept: ContactBody = {
        ...held,
        doors_from_peer: [...held.doors_from_peer, reply],
      };
      await acceptWithin(tx, deps, peer, kept);
      // A door of theirs stored: the one signal a stored door raises, so what
      // waited on their doors is judged again — as a hand-over's merge raises it.
      emitDoorsChanged(tx, peer);
      return "crossed-kept-ours";
    }
    // Our request's rows go with our conversation: an unsent `dm.request` of it would
    // hold the accept of theirs behind its key (`dm:<peer>`). Doors stay: the relation goes on.
    // MUTATION: not settled — our dead request holds the accept that makes the friendship.
    await settleRelationRows(tx, deps, {
      peerUserId: peer,
      conversationId: held.conversation_id,
      handovers: false,
      end: "crossed_took_theirs",
    });
    await eraseDm(tx, {
      selfUserId: deps.selfUserId,
      conversationId: held.conversation_id,
      reason: "cancelled",
    });
    // Their relation, laid above ours: our request asked at `held.generation`, and a
    // sibling's copy of it must never outrank the conversation both sides now keep.
    // MUTATION: `generation: body.generation` — a sibling's unsent requested_out of a higher
    //   generation wins the merge and the friendship is a request again on every device.
    const { wire_gen: _ours, ...heldBody } = held;
    const theirs: ContactBody = {
      ...heldBody,
      conversation_id: body.conversation_id,
      ...receivedGeneration(body.generation, held),
      doors_from_peer: [...held.doors_from_peer, reply],
    };
    await acceptWithin(tx, deps, peer, theirs);
    emitDoorsChanged(tx, peer);
    return "crossed-took-theirs";
  }

  if (held?.state === "requested_in") {
    // They started over while their earlier request waits here unanswered (a
    // friend QR scanned again, `requestDm`): the earlier one is erased, so no
    // request nobody can answer stays in the list.
    // MUTATION: the earlier request kept — a dead request beside the new friendship.
    await eraseDm(tx, {
      selfUserId: deps.selfUserId,
      conversationId: held.conversation_id,
      reason: "cancelled",
    });
  }

  // What the new relation starts from: the held record, or — when they started over while
  // `active` — that record as a close would have left it.
  let previous = held;
  // A request made before the friendship it would replace is a late copy of an ask that
  // friendship answered, never a start-over: erasing on it would end a live
  // friendship. By name, dropped. `created_at` is the requester's word, bounded above at parse.
  // MUTATION: not asked — a delayed copy of an old request erases the chat it led to.
  if (held?.state === "active" && Date.parse(body.created_at) < held.state_at) {
    logger.info("dm_request.stale_while_active", { generation: body.generation });
    return "dropped-stale";
  }
  if (held?.state === "active") {
    // They started over (a generation we never heard close, or an account that
    // lost its records): the new request is taken as asked, and the relation it replaces
    // ends here as a close would end it.
    logger.warn("dm_request.while_active", { generation: body.generation });
    // The contact leaves `active` here, so the doors we handed it can ring no more (S-M1's rule): a co-member's are silenced and carried into the new record, as a close
    // leaves them; any other's are revoked. MUTATION: neither — they keep `rings = 1`
    // for the rest of their week, out of every record.
    const left = closedRecord(peer, held, at);
    // What this device still had to send for the replaced relation goes with it, before the
    // new relation queues its own: its stuck hand-over and accept held the new ones.
    await settleRelationRows(tx, deps, {
      peerUserId: peer,
      conversationId: held.conversation_id,
      handovers: !left.keepsDoors,
      end: "peer_started_over",
    });
    await silenceLeftContact(tx, deps, held, left.keepsDoors);
    if (!left.keepsDoors) await deps.doors.queueRevokeHandedTo(tx, held);
    // A relation is ONE record per peer, and the chat is its projection: the replaced
    // conversation is erased in this transaction, as a close erases it. Siblings follow the new
    // record (`layDmFromRecord` erases the older DM).
    // MUTATION: kept — the friend is listed once per scan, and the old chat cannot be deleted
    //   (no record names it: DM_NOT_A_RELATION).
    await eraseDm(tx, {
      selfUserId: deps.selfUserId,
      conversationId: held.conversation_id,
      reason: "deleted",
    });
    previous = left.next;
  }

  // Above every generation held of the peer (`receivedGeneration`); the requester's
  // number rides in `wire_gen` for the accept and the close.
  const gen = receivedGeneration(body.generation, previous);
  // Judged after the commit unless nothing needs judging.
  // MUTATION: `false` — every request is shown before its requester's tier is known, and a
  //   modified Free client reaches a Premium account's requests.
  const hidden = await tierCheckPending(tx, deps, e);
  const fresh = newContact({
    conversationId: body.conversation_id,
    generation: gen.generation,
    state: "requested_in",
    at,
    previous,
  });
  const contact: ContactBody = {
    ...fresh,
    ...(gen.wire_gen !== undefined ? { wire_gen: gen.wire_gen } : {}),
    ...(hidden ? { tier_check: "pending" as const } : {}),
    // When the requester asked, on the server's clock (its `created_at`, bounded above at parse):
    // the request closes on the same thirty days on both sides.
    asked_at: Date.parse(body.created_at),
    // A co-member's doors from the peer stay beside the reply door (`newContact` carries them).
    doors_from_peer: [...fresh.doors_from_peer, reply],
  };
  await deps.records.put("contact", peer, contact, tx);
  // Their reply door is stored: `DOORS_CHANGED`, as every stored door raises.
  // MUTATION: not raised — a device of theirs settled unplaceable stays skipped by the unasked
  //   pass until their roster moves or the device asks.
  emitDoorsChanged(tx, peer);
  // A hidden request lays no conversation: nothing lists it, counts it or tells of it until it
  // is allowed (`judgeRequestTiers` lays it then).
  // MUTATION: laid while hidden — the card shows before the rule is judged.
  if (!hidden) {
    await projectDm(tx, {
      selfUserId: deps.selfUserId,
      peerUserId: peer,
      conversationId: body.conversation_id,
      state: "requested_in",
      at: body.created_at,
    });
  }

  if (body.friend_secret !== undefined) {
    // One-shot: the QR leaves this device's pool and its door is revoked
    // in this commit; a second scan finds the door closed. Judged by the minute the server
    // took the deposit, not by when this phone reads it.
    const qr = await deps.doors.takeQrBySecret(tx, body.friend_secret, e.depositedMin);
    if (qr) {
      // No tier gate here, ON PURPOSE: the contact rule
      // (contactRequestTiers.json; Free → Free, Premium → Free and Premium, VIP →
      // all) keeps a higher tier from requests it did not ask for. A friend QR is
      // shown by its owner to someone standing next to them, IN PERSON ONLY: that
      // is consent, the same as the higher tier reaching out first, so a Free
      // scanner of a Premium or VIP's code becomes their friend. Any other path is
      // judged by this recipient's device from the requester's verified tier
      // certificate (`requestTierJudge.ts`); the sender's search row
      // (`searchRowTier`) only refuses up front. Held by
      // friend-qr-crosses-tier-rule.test.ts and dm-request-tier-recipient.test.ts.
      // The QR's screen learns from the record that its code was used, and by whom.
      await acceptWithin(tx, deps, peer, { ...contact, via_qr: qr.door_id });
      if (body.friend_fp !== undefined) {
        await verifyScanner(tx, deps, peer, body.friend_fp, e.replyRosterCurrent === true);
      }
      return "auto-accepted";
    }
    // Not a QR this device shows (another device of ours showed it, or the
    // screen was closed): an ordinary request. The showing device accepts, and
    // the record's state rank (active > requested_in) settles every device.
    logger.info("dm_request.friend_secret_not_held", {});
  }
  if (hidden) {
    tx.emit(REQUEST_TIER_CHECK_WANTED);
    return "awaiting-tier";
  }
  return "requested-in";
}

/** Emitted (after the commit) when a request landed hidden: `judgeRequestTiers` is owed a pass. */
export const REQUEST_TIER_CHECK_WANTED = "request_tier_check_wanted";

/**
 * Whether a received request waits hidden for its requester's tier. Not when it came
 * through a friend QR door of ours (`doorKind` is the server's word: a code shown in person; never the sender's `friend_secret`, which a modified client can put on any
 * request), nor when every tier may ask this account. An own tier not known here is not
 * guessed: the request waits.
 */
async function tierCheckPending(
  tx: Tx,
  deps: IncomingRequestDeps,
  e: OpenedControlFields,
): Promise<boolean> {
  // MUTATION: `body.friend_secret !== undefined` — a modified client adds a made-up secret to
  //   an intro door's request and skips the rule.
  if (e.doorKind === "qr") return false;
  return requestTierVerdict(null, await deps.ownTier(tx)) !== "allowed";
}

export type RequestTierVerdict = "allowed" | "refused" | "unjudged";

/**
 * The contact rule for a RECEIVED request, on the requester's VERIFIED tier (null:
 * not known) and this account's own (null: not known here). Unknown is never FREE: what cannot
 * be judged is `unjudged`, unless every tier may ask this account, which needs no requester's
 * tier at all. One rule with the sender's (`contactRequestTiers.json`).
 */
export function requestTierVerdict(requester: Tier | null, own: Tier | null): RequestTierVerdict {
  // MUTATION: an unknown own tier read as FREE — a Premium phone that has not read its own
  //   subscription yet shows every Free account's request.
  if (own === null) return "unjudged";
  // MUTATION: not asked — every request to a Free account waits hidden for a certificate.
  if (anyTierMayRequest(own)) return "allowed";
  if (requester === null) return "unjudged";
  // MUTATION: arguments swapped — a Premium recipient refuses a VIP's request.
  return canSendContactRequestTo(requester, own) ? "allowed" : "refused";
}

/**
 * The showing side's half of the in-person verification: the scanner's
 * fingerprint, which only a phone that read the code could send (the request is
 * sealed to the code's door and carries its secret), against the identity this
 * device pinned for the sender when it read the reply door before opening the
 * request. Equal → the contact is verified in this transaction (a process killed after the commit can no longer leave it unverified); different →
 * said by name and nothing recorded; nothing pinned → said, and the contact stays
 * unverified. What cannot be recorded is said by name and never thrown: the request
 * is applied whatever the verification answers.
 */
async function verifyScanner(
  tx: Tx,
  deps: IncomingRequestDeps,
  peer: string,
  friendFp: string,
  rosterCurrent: boolean,
): Promise<void> {
  // The roster the sender's reply door served was not judged current (refused, rolled back, a
  // second history): the identity pinned may be stale, and nobody is vouched for on it.
  // MUTATION: not asked — a scanner is recorded verified over a stale or refused chain.
  if (!rosterCurrent) {
    logger.warn("friend_qr.verify_unavailable", { side: "shown", reason: "roster-not-current" });
    return;
  }
  const check = await checkScannerFingerprint({ peerUserId: peer, friendFp }, deps, tx);
  // MUTATION: a mismatch recorded as verified — a phone that read the code but
  // answers with another identity is vouched for.
  if (check.kind !== "matched") return;
  const result = await recordVerificationWithin(
    {
      peerUserId: peer,
      self: await deps.friendVerification.selfIdentity(tx),
      nowIso: deps.friendVerification.nowIso(),
    },
    deps,
    tx,
  );
  if (!result.recorded) {
    logger.warn("friend_qr.verify_not_recorded", { side: "shown", why: result.why });
    return;
  }
  logger.info("friend_qr.shown_side_verification", { recorded: true });
}
