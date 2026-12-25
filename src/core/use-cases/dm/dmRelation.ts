/**
 * A DM relation on this device: the pieces the request,
 * accept and close use cases and their appliers share.
 *
 * The relation's truth is the `contact` record, which every own device
 * holds. The chat list and the requests screen read the local DIRECT
 * conversation and its two participant rows, as they always did; those rows are
 * a PROJECTION of the record, written here and only here (`projectDm`), in the
 * transaction that puts the record. The server holds neither: there is no DM
 * row on the server.
 *
 *   requested_out  conversation PENDING_ACCEPTANCE, self ACCEPTED, peer PENDING (invited by self)
 *   requested_in   conversation PENDING_ACCEPTANCE, self PENDING (invited by peer), peer ACCEPTED
 *   active         conversation ACTIVE, both ACCEPTED
 *   closed         the conversation is erased (`armConversationWipe`)
 *
 * A DM's positions are the author's, so every DIRECT conversation is
 * written `seq_domain = 'author'`.
 */
import { dropDmWaits, releaseDmWaits } from "@/data/repositories/DepositWaitingRepository";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { armConversationWipe, isConversationClosed } from "@/data/repositories/conversationWipes";
import { closeUnsentRelationRows, unsentRelationRow } from "@/data/repositories/OutboxRepository";
import { PROFILE_WANTED, ensureUserStubs } from "@/data/repositories/userStub";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import {
  coMemberConversationId,
  enqueueRelationRow,
  isCoMemberConversationId,
  readContact,
  wireGeneration,
  withAcceptDoor,
  type ContactBody,
  type ContactState,
  type DoorKeeper,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import { generateUUID } from "@/shared/uuid";
import { layConversationSeen } from "@/data/repositories/ParticipantRoomRepositories";
import type { GroupSeenBody } from "@/data/crypto/v2/accountRecord";
import { peerTrustTopic } from "@/data/crypto/v2/peerTrust";
import { deviceTag, recordTag } from "@/shared/logTags";

export const DM_REQUEST_OP = "dm.request" as const;
export const DM_ACCEPT_OP = "dm.accept" as const;
export const DM_CLOSE_OP = "dm.close" as const;

export type CloseReason = "declined" | "cancelled" | "deleted";

/**
 * The event a `dm.close` row travels as. The requester's cancel of its own
 * unanswered request is `dm.cancel`, a first contact's event: while the request stands the only
 * door to the peer is the one it went through (their intro door, or the friend QR scanned), which
 * carries first contacts alone. Every other close (a decline through the requester's reply door,
 * a delete of a friendship) is `dm.close`, through a contact door. One body, one row op: only the
 * wire type differs, decided from the row's reason (`closeWithin` writes `cancelled` for every
 * close of a `requested_out` relation).
 * MUTATION: always `dm.close` — the cancel has no door, is refused `no-contact-door`, and the
 *   asked phone keeps the request.
 */
export function closeEventTypeOf(body: unknown): "dm.close" | "dm.cancel" {
  return (body as { reason?: unknown } | null)?.reason === "cancelled" ? "dm.cancel" : "dm.close";
}

/** The `dm.request` event body, with the reply door and the addressee inside the seal. */
export interface DmRequestBody {
  /** The account the request is addressed to: an own copy's reader needs it. */
  to_user_id: string;
  conversation_id: string;
  generation: number;
  created_at: string;
  /** The contact door the requester handed for the answer (the `0x05` frame's reply door, with its id and expiry). */
  reply_door: HandedDoor;
  friend_secret?: string;
}

export interface DmAcceptBody {
  to_user_id: string;
  conversation_id: string;
  generation: number;
}

export interface DmCloseBody {
  to_user_id: string;
  conversation_id: string;
  generation: number;
  reason: CloseReason;
}

/** What every relation row of the outbox carries; C1's scheduler never sends it as an RPC. */
export interface DmRelationPayload {
  peer_user_id: string;
  event_id: string;
  own_copy: boolean;
  body: DmRequestBody | DmAcceptBody | DmCloseBody;
}

export interface RelationDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  records: Pick<AccountRecords, "put">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  doors: DoorKeeper;
  selfUserId: string;
  /**
   * Queue this account's `profile.grant` to `peerUserId` behind `parentOutboxId`
   * (the request shows who is asking; the accept shows who accepted).
   * profileMail's, through `relationOf`. `ownCode`: the accept is the automatic one of a scan
   * of this account's own friend code (`via_qr` on the record it lays): the owner showed the
   * code, so the friend it makes gets the profile with the accept, Ghost Trail or not.
   */
  queueProfileGrant(
    tx: Tx,
    peerUserId: string,
    parentOutboxId: string,
    opts?: { ownCode: boolean },
  ): Promise<void>;
  /** The safety-number verification of the peer ends with the relation (`PeerTrustRepository`). */
  peerTrust: { endVerification(peerUserId: string, tx: Tx): Promise<void> };
  now?: () => number;
}

export const nowOf = (deps: { now?: () => number }): number => deps.now?.() ?? Date.now();

/**
 * The peer of the DM `conversationId`, from the contact records (through the
 * records repository, never the `contacts` projection), or null.
 */
export async function peerOfConversation(
  tx: Tx,
  doors: Pick<DoorKeeper, "listContacts">,
  conversationId: string,
): Promise<string | null> {
  const held = await doors.listContacts(["requested_out", "requested_in", "active", "closed"], tx);
  return held.find(h => h.contact.conversation_id === conversationId)?.peerUserId ?? null;
}

/**
 * Write the local DIRECT conversation and its two participant rows as the
 * contact's state says. Idempotent: re-running a state writes nothing new.
 * `closed` is not projected here: a closed relation is erased (`eraseDm`).
 *
 * This is a writer of participant rows, so it owes what every such writer
 * owes (`userStub.ts`): the peer gets a STUB `users` row and `ProfileSync` is
 * asked for its profile. Without it the account that RECEIVES a request holds
 * no row for the requester: the grant's one read is the only one ever made,
 * and a request drawn before it lands (or after it failed) shows nobody for
 * good.
 */
export async function projectDm(
  tx: Tx,
  input: {
    selfUserId: string;
    peerUserId: string;
    conversationId: string;
    state: Exclude<ContactState, "closed" | "co_member">;
    at: string;
  },
): Promise<void> {
  const { selfUserId: me, peerUserId: peer, conversationId: id, state, at } = input;
  const status = state === "active" ? "ACTIVE" : "PENDING_ACCEPTANCE";
  const createdBy = state === "requested_in" ? peer : me;
  await tx.execute(
    `INSERT INTO conversations
       (conversation_id, conversation_type, created_by, created_at, updated_at, status, seq_domain)
     VALUES (?, 'DIRECT', ?, ?, ?, ?, 'author')
     ON CONFLICT(conversation_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
       WHERE conversations.status IS NOT excluded.status`,
    [id, createdBy, at, at, status],
  );
  const selfStatus = state === "requested_in" ? "PENDING" : "ACCEPTED";
  const peerStatus = state === "requested_out" ? "PENDING" : "ACCEPTED";
  for (const [user, acceptance, invitedBy] of [
    [me, selfStatus, state === "requested_in" ? peer : null],
    [peer, peerStatus, state === "requested_out" ? me : null],
  ] as const) {
    await tx.execute(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, invited_by)
       VALUES (?, ?, ?, 'MEMBER', ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET acceptance_status = excluded.acceptance_status
         WHERE conversation_participants.acceptance_status IS NOT excluded.acceptance_status`,
      [generateUUID(), id, user, acceptance, at, invitedBy],
    );
  }
  // The account's seen cursors of this DM, recorded by another own device before this row
  // existed (the record's projection lays nothing on a row that is not there): laid now.
  // MUTATION: not laid — a reaction seen on the other phone stays a badge here for good.
  const seen = await tx.get<{ body: string }>(
    `SELECT body FROM account_records_local WHERE kind = 'group-seen' AND key = ? AND deleted = 0`,
    [id],
  );
  if (seen) await layConversationSeen(tx, me, id, JSON.parse(seen.body) as GroupSeenBody);
  // MUTATION: no stub — the requester has no row, nothing sweeps for its profile.
  if ((await ensureUserStubs(tx, [peer], at)).length > 0) {
    tx.emit("users_changed", { userId: peer });
    tx.emit(PROFILE_WANTED);
  }
  tx.emit("conversations_changed", { conversationId: id });
  // An OPEN chat reads its conversation and its participants on these two, not on the
  // list's event: without them an accept left "Waiting for … to accept" on screen
  // until the chat was left and opened again (iPhone 13).
  tx.emit(`conversation_meta_changed:${id}`);
  tx.emit(`participants_changed:${id}`);
  // What arrived for this DM before it was laid here (`dm-pending`) is due in this same
  // transaction and applied after its commit, in mailbox order.
  // MUTATION: not released — the first messages of a chat accepted on a sibling never show.
  await releaseDmWaits(tx, id, Date.now());
}

/**
 * The DM conversation of a contact record this device LAID (a whole listing, a fetch of a
 * changed record, a merge after a lost compare-and-set), never one it put itself: the act
 * that puts a record projects its own conversation (`projectDm` / `eraseDm`, with the
 * close's own reason), so this runs only for what another device of the account decided.
 *
 * A device added to the account lists every contact record at its first
 * serving, and the `contact` projection laid only the `contacts` row; the conversation the
 * chat list reads came only from the own copies of the moment (`dm.request` / `dm.accept`),
 * which a device added later never receives. It held every contact and showed no chat.
 *
 * Within one conversation id the relation only moves forward (requested → active → closed;
 * a new generation is a new conversation id, `requestWithin`), so this never moves it back:
 * - an erased conversation stays erased (closed is final for its id);
 * - an ACTIVE conversation is not put back to a request by a record that still says one (a
 *   sibling's accept reaches this device as its own copy before its record does);
 * - `closed` erases the conversation if this device holds it; one it never held stays absent;
 * - a record that names no conversation (`co_member`, or the `closed` a group removal leaves
 *   of one) erases exactly the DM it says it ended (`ended_conv`, set by `closedRecord`), if
 *   this device still holds it, as the close erased it on the device that closed (the Seeker kept a chat the peer had deleted, and the peer's own close, arriving after the
 *   record, was refused `no_such_conversation`). It erases nothing else: a co-member record a
 *   group made ended no DM, and a DM it does not name is another relation — a pending request
 *   or a friendship a sibling's record has not reached yet (review fix 6: a sibling's
 *   co-member put erased the requester's conversation and the peer's accept was refused
 *   `no_such_request`). The merge makes the end win over every copy of the DM it ended
 *   (`mergeContact`), so the record laid here is that DM's end, never a stale copy.
 * - a relation is ONE record per peer, so a record naming a DM erases every OLDER DM of the peer
 *   this device holds: the device that took the new relation erased the one it
 *   replaced in that transaction (a peer that started over while `active`, a scan that started
 *   over an unanswered request), and a sibling only ever hears the new record. Older is by the
 *   conversation's own `created_at` against the named DM's (its row's, or the record's
 *   `state_at` when this device holds none yet): a DM laid here AFTER the named one (a newer
 *   relation's own copy that reached this device before its record) is not older, and stays.
 *   MUTATION: no erase — a sibling of the shown side lists the friend twice.
 */
export async function layDmFromRecord(
  tx: Tx,
  input: {
    selfUserId: string;
    peerUserId: string;
    contact: ContactBody;
    /** The laid record's id and this device, for the line; never a user id. */
    trace?: { recordId: string; deviceId: string | null };
  },
): Promise<void> {
  const { selfUserId, peerUserId, contact, trace } = input;
  const id = contact.conversation_id;
  // One line per record laid, its outcome by name and no user id (a device
  // run must prove which branch a DM took — an absent line is not "laid").
  const said = (outcome: string) =>
    logger.info("dm.record_laid", {
      outcome,
      state: contact.state,
      gen: contact.generation,
      ...(trace
        ? {
            record: recordTag(trace.recordId),
            dev: trace.deviceId === null ? null : deviceTag(trace.deviceId),
          }
        : {}),
    });
  if (contact.state === "co_member" || isCoMemberConversationId(id)) {
    const ended = contact.ended_conv;
    const held = await heldDmsWith(tx, selfUserId, peerUserId);
    // MUTATION: every held DM erased — a sibling's co-member put ends a pending request or a
    //   friendship it never knew of.
    const dm = ended === undefined ? undefined : held.find(d => d.conversation_id === ended);
    if (dm) {
      // MUTATION: skipped — the sibling keeps the chat the peer ended.
      await eraseDm(tx, { selfUserId, conversationId: dm.conversation_id, reason: "deleted" });
      return said(`erased:${contact.state}`);
    }
    // The DM it ended is not held here: what was kept for that chat goes, whether the record is
    // closed or a co-member's (a peer who stays in a group with this account), and whatever
    // other DM of the peer this device holds.
    // MUTATION: only for a closed record — a chat deleted on a sibling with a peer who shares a
    //   group stays sealed here for 30 days.
    if (ended !== undefined) await dropDmWaits(tx, ended);
    // Held DMs it does not name are other relations: left, by name.
    if (held.length > 0) return said(`skipped:${contact.state}_other_dm`);
    return said(contact.state === "co_member" ? "skipped:co_member" : "skipped:closed_not_held");
  }
  // A live record over a chat this device erased is its own fact, by name: no writer
  // leaves it any more (every erase of a relation's chat moves its record), and a request meets
  // it by starting over (`requestDm`).
  if (await isConversationClosed(tx, id)) {
    return said(contact.state === "closed" ? "skipped:erased" : "skipped:erased_live");
  }
  const held = await tx.get<{ status: string; created_at: string }>(
    `SELECT status, created_at FROM conversations WHERE conversation_id = ?`,
    [id],
  );
  if (contact.state === "closed") {
    // MUTATION: a closed record never erasing — a sibling's closed DM stays open here.
    if (held) await eraseDm(tx, { selfUserId, conversationId: id, reason: "deleted" });
    else await dropDmWaits(tx, id);
    return said(held ? "erased" : "skipped:closed_not_held");
  }
  const replaced = await eraseReplacedDms(tx, {
    selfUserId,
    peerUserId,
    named: id,
    since: Date.parse(held?.created_at ?? new Date(contact.state_at).toISOString()),
  });
  if (replaced > 0) logger.info("dm.record_replaced_dms", { erased: replaced });
  // A request whose requester's tier is not judged yet is shown nowhere: the pass
  // that allows it lays it, here or on the sibling that judged it (its record clears the check).
  // MUTATION: laid — a sibling shows the request the rule has not judged.
  if (contact.state === "requested_in" && contact.tier_check === "pending") {
    return said("skipped:tier_pending");
  }
  // MUTATION: no forward-only guard — a listing that lays the request record behind an
  // accept's own copy turns the open chat back into a request.
  if (held?.status === "ACTIVE" && contact.state !== "active") {
    return said("skipped:active_held");
  }
  said(held ? "laid:held" : "laid:new");
  await projectDm(tx, {
    selfUserId,
    peerUserId,
    conversationId: id,
    state: contact.state,
    at: new Date(contact.state_at).toISOString(),
  });
}

/**
 * Erase the DMs of `peerUserId` this device holds that are not `named` and were created before
 * `since` (ms): the relations a newer one replaced (`layDmFromRecord`). Returns how
 * many it erased.
 */
async function eraseReplacedDms(
  tx: Tx,
  input: { selfUserId: string; peerUserId: string; named: string; since: number },
): Promise<number> {
  let erased = 0;
  for (const dm of await heldDmsWith(tx, input.selfUserId, input.peerUserId)) {
    if (dm.conversation_id === input.named) continue;
    // MUTATION: the time not asked (every other held DM erased) — a newer relation's own copy
    //   laid before its record is erased by the older record's lay, and the record that follows
    //   finds it erased.
    if (!(Date.parse(dm.created_at) < input.since)) continue;
    await eraseDm(tx, {
      selfUserId: input.selfUserId,
      conversationId: dm.conversation_id,
      reason: "deleted",
    });
    erased++;
  }
  return erased;
}

/**
 * The DIRECT conversations this device holds with `peerUserId` and has not erased: the DMs a
 * record of the peer may end. Read in the caller's transaction.
 */
export async function heldDmsWith(
  tx: Tx,
  selfUserId: string,
  peerUserId: string,
): Promise<Array<{ conversation_id: string; created_at: string }>> {
  const rows = await tx.getAll<{ conversation_id: string; created_at: string }>(
    `SELECT c.conversation_id, c.created_at FROM conversations c
       JOIN conversation_participants peer
         ON peer.conversation_id = c.conversation_id AND peer.user_id = ?
       JOIN conversation_participants me
         ON me.conversation_id = c.conversation_id AND me.user_id = ?
      WHERE c.conversation_type = 'DIRECT'
      ORDER BY c.conversation_id`,
    [peerUserId, selfUserId],
  );
  const open: Array<{ conversation_id: string; created_at: string }> = [];
  for (const r of rows) if (!(await isConversationClosed(tx, r.conversation_id))) open.push(r);
  return open;
}

/**
 * The relation with `peerUserId` as this device holds it: the record's state and
 * conversation, and whether that conversation is HELD here (laid and not erased). Two facts the
 * friend QR's screen used to draw as one: a record `active` whose chat this device does not hold
 * is not "friends" on this phone. null: no record.
 */
export async function readRelationHere(
  deps: Pick<RelationDeps, "db" | "selfUserId">,
  peerUserId: string,
): Promise<{ state: ContactState; conversationId: string; conversationHeld: boolean } | null> {
  return deps.db.runInTransaction(async tx => {
    const c = await readContact(tx, peerUserId);
    if (!c) return null;
    const held = await heldDmsWith(tx, deps.selfUserId, peerUserId);
    return {
      state: c.state,
      conversationId: c.conversation_id,
      conversationHeld: held.some(d => d.conversation_id === c.conversation_id),
    };
  });
}

/** What this device's record of `peerUserId` says, for a log line: no user id. */
export interface ContactTrace {
  record: string | null;
  state: string | null;
  gen: number | null;
}

/** The contact record held of `peerUserId`, read in `tx`, as a trace. */
export async function traceContact(tx: Tx, peerUserId: string): Promise<ContactTrace> {
  const row = await tx.get<{ record_id: string; body: string; deleted: number }>(
    `SELECT record_id, body, deleted FROM account_records_local WHERE kind = 'contact' AND key = ?`,
    [peerUserId],
  );
  if (!row) return { record: null, state: null, gen: null };
  if (Number(row.deleted) === 1)
    return { record: recordTag(row.record_id), state: "deleted", gen: null };
  const body = JSON.parse(row.body) as { state?: unknown; generation?: unknown };
  return {
    record: recordTag(row.record_id),
    state: typeof body.state === "string" ? body.state : null,
    gen: typeof body.generation === "number" ? body.generation : null,
  };
}

/** The fields a relation line carries: this device, the record, what it held and holds now. */
export function relationTraceFields(
  deviceId: string | null | undefined,
  before: ContactTrace,
  after: ContactTrace,
): Record<string, unknown> {
  return {
    // Absent is said as null, never as a tag of nothing.
    dev: deviceId ? deviceTag(deviceId) : null,
    record: after.record ?? before.record,
    held_state: before.state,
    held_gen: before.gen,
    state: after.state,
    gen: after.gen,
  };
}

/**
 * Why a relation's unsent rows were closed: the relation was closed here (a decline, a
 * cancel, a delete, a block's, a scan starting over), the peer started over while it was
 * `active`, or the peer's close (or cancel, or this account's own close from a sibling) arrived.
 */
export type RelationEnd =
  "closed_here" | "peer_started_over" | "peer_closed" | "own_close_copy" | "crossed_took_theirs";

/**
 * THE ONE RULE for a relation that ends or is replaced on this device: in the
 * transaction that ends it, the rows this account still has to send FOR it are closed, terminal
 * and named (`RELATION_SUPERSEDED`): its `dm.request` / `dm.accept` / `dm.close` rows of
 * `conversationId`, and, when the relation's doors are revoked with it (`handovers`: not a
 * co-member's, whose doors the group still uses), every `door.handover` to the peer. Called
 * BEFORE the end queues anything of its own (a close, the next relation's hand-over and accept),
 * so nothing new is touched. A row of the old relation left PENDING held every later row of its
 * order key behind it: the next generation's hand-over and accept to that peer never left the
 * phone, and its close waited behind them (seen on the shown side of a friend QR).
 * MUTATION: not called from an end — that end's stale rows hold the next relation's for good.
 */
export async function settleRelationRows(
  tx: Tx,
  deps: Pick<RelationDeps, "selfUserId">,
  input: { peerUserId: string; conversationId: string; handovers: boolean; end: RelationEnd },
): Promise<void> {
  const { closed, marked } = await closeUnsentRelationRows(tx, {
    userId: deps.selfUserId,
    peerUserId: input.peerUserId,
    conversationId: input.conversationId,
    handovers: input.handovers,
    why: input.end,
  });
  if (closed.length === 0 && marked.length === 0) return;
  const ops: Record<string, number> = {};
  for (const r of closed) {
    const name = r.type ?? r.op;
    ops[name] = (ops[name] ?? 0) + 1;
  }
  // `in_flight`: rows the scheduler runs now, closed at their hand-back if they do not land.
  logger.info("dm.relation_rows_closed", {
    end: input.end,
    closed: closed.length,
    in_flight: marked.length,
    ops,
  });
}

/**
 * Erase the DM `conversationId` from this device: the wipe (by conversation id;
 * every generation has its own) and this account's departure.
 */
export async function eraseDm(
  tx: Tx,
  input: { selfUserId: string; conversationId: string; reason: CloseReason | "peer_vanished" },
): Promise<void> {
  await armConversationWipe(tx, {
    conversationId: input.conversationId,
    userId: input.selfUserId,
    reason: input.reason === "peer_vanished" ? "peer_vanished" : "deleted",
    markSelfLeft: true,
  });
  // What was kept for this chat before it was laid (`dm-pending`) can never be applied now.
  // MUTATION: left — a refused requester's messages stay on the device, sealed, for 30 days.
  await dropDmWaits(tx, input.conversationId);
  tx.emit("conversations_changed", { conversationId: input.conversationId });
  // This account's participation ended (`markSelfLeft`): the open chat of it hears
  // it, finds no role left and leaves — at the close, not when the wipe drain runs
  // later (a chat the peer closed stayed open and empty).
  tx.emit(`participants_changed:${input.conversationId}`, {
    conversationId: input.conversationId,
  });
}

/**
 * The relation is gone on both sides: what was verified about the peer ends
 * with it, so a chat re-opened later never shows "Verified" from an earlier
 * relationship. The VERIFICATION ends, not the pinned key: a re-added contact
 * under another key shows as changed.
 */
export async function endVerificationOf(
  tx: Tx,
  deps: Pick<RelationDeps, "peerTrust">,
  peerUserId: string,
): Promise<void> {
  await deps.peerTrust.endVerification(peerUserId, tx);
  tx.emit(peerTrustTopic(peerUserId));
}

/** Queue one relation row (`dm.request` / `dm.accept` / `dm.close`) inside `tx` (`enqueueRelationRow`). */
export async function queueRelationRow(
  tx: Tx,
  deps: Pick<RelationDeps, "outbox">,
  op: typeof DM_REQUEST_OP | typeof DM_ACCEPT_OP | typeof DM_CLOSE_OP,
  peerUserId: string,
  body: DmRelationPayload["body"],
  opts: { parentOutboxId?: string } = {},
): Promise<string> {
  return enqueueRelationRow(deps.outbox, tx, op, peerUserId, body, opts);
}

/**
 * Accept the request held as `requested_in`, inside `tx`: the record turns
 * `active`, the conversation opens, and a hand-over (a door from this device's
 * pool, our call grant, our intro door) goes first, the `dm.accept` behind it,
 * our profile grant behind that. Shared by the user's accept, a crossed
 * request, and a friend QR's automatic accept.
 */
export async function acceptWithin(
  tx: Tx,
  deps: RelationDeps,
  peerUserId: string,
  contact: ContactBody,
): Promise<void> {
  const at = nowOf(deps);
  // An accepted relation is judged: a hidden request this account answers by asking
  // them itself (a crossed ask, a scan of their code) is consent, and the check ends with it.
  // MUTATION: carried — an active contact keeps a pending check a later merge reads as hidden.
  // A request's reply door (`reply_door`, a crossed ask's own) is no part of a friendship.
  const { tier_check: _judged, reply_door: _asked, ...asked } = contact;
  // The peer's handle and key are kept now (`withContactIdentities`): with no
  // door left, they are the only way to reach it again, and the primary's pass may come too late.
  // MUTATION: not recorded — an accept that died with the reply door has no name to reach the
  //   requester by.
  const active = await deps.doors.withContactIdentities(tx, peerUserId, {
    ...asked,
    state: "active",
    state_at: at,
  });
  await queueAcceptSends(tx, deps, peerUserId, active, { project: true });
}

/**
 * A re-ask of a request this account already ACCEPTED, whose accept the requester never confirmed
 * (`applyIncomingRequest`): its reply door died with its device, or ran out,
 * before our accept was read. Answered as the accept was, inside `tx`: `contact` (the record with
 * the re-ask's reply door merged) keeps its state and its `state_at`, the accept stands
 * unconfirmed again for the door its new hand-over carries, and the same sends go out through the
 * new door. Nothing is erased and the chat is left as it is: the same relation, asked again.
 */
export async function reanswerWithin(
  tx: Tx,
  deps: RelationDeps,
  peerUserId: string,
  contact: ContactBody,
): Promise<void> {
  const active = await deps.doors.withContactIdentities(tx, peerUserId, contact);
  // MUTATION: projected again — the chat jumps in the list and its activation time moves.
  await queueAcceptSends(tx, deps, peerUserId, active, { project: false });
}

/**
 * What an accept sends, inside `tx`: a hand-over (a door from this device's pool, our call
 * grant, our intro door) first — the relation's first, which puts `active` — the `dm.accept`
 * behind it, the conversation opened (`project`: a re-answer leaves the chat as it is), and our
 * profile grant behind the accept. The accept stands unconfirmed for the door that hand-over
 * carried (`accept_unconfirmed`): only the requester's word naming that door,
 * or its own accept, confirms it (`DoorKeeper.mergeHandover`, `applyIncomingAccept`). An accept of
 * the conversation still unsent here is not queued twice: it goes when a door of theirs wakes it.
 * MUTATION: not set — an accept that died with the reply door is never asked again, and the chat
 *   shows a friend whose messages go nowhere.
 */
async function queueAcceptSends(
  tx: Tx,
  deps: RelationDeps,
  peerUserId: string,
  active: ContactBody,
  opts: { project: boolean },
): Promise<void> {
  // The relation's first hand-over: the requester judged us by the request's reads
  // on the session it opened, so its seal never forces a second handshake — a co-member turning
  // contact included.
  const { outboxId: handover, contact: handed } = await deps.doors.queueHandover(
    tx,
    peerUserId,
    active,
    { firstOfRelation: true },
  );
  const before = new Set(active.doors_to_peer.map(d => d.door_id));
  const door = handed.doors_to_peer.find(d => !before.has(d.door_id));
  if (!door) throw new Error("dmRelation: the accept's hand-over named no new door");
  await deps.records.put(
    "contact",
    peerUserId,
    withAcceptDoor(handed, door.door_id, deps.doors.wordNow()),
    tx,
  );
  // MUTATION: no check — a re-ask while the accept still waits for a door queues a second one.
  const queued = await unsentRelationRow(tx, {
    userId: deps.selfUserId,
    peerUserId,
    conversationId: active.conversation_id,
    op: DM_ACCEPT_OP,
  });
  const accept =
    queued ??
    (await queueRelationRow(
      tx,
      deps,
      DM_ACCEPT_OP,
      peerUserId,
      {
        to_user_id: peerUserId,
        conversation_id: active.conversation_id,
        // The requester's generation: ours may stand above it.
        // MUTATION: `contact.generation` — the requester drops an accept laid above its number.
        generation: wireGeneration(active),
      },
      { parentOutboxId: handover },
    ));
  if (opts.project) {
    await projectDm(tx, {
      selfUserId: deps.selfUserId,
      peerUserId,
      conversationId: active.conversation_id,
      state: "active",
      at: new Date(nowOf(deps)).toISOString(),
    });
  }
  // After the conversation is laid in: the grant's tier is the one it gives. The fact that the
  // accept is the owner's own code's is read off the record this accept lays, here alone.
  // MUTATION: not passed — under Ghost Trail the friend made from the owner's code sees "User".
  await deps.queueProfileGrant(tx, peerUserId, accept, { ownCode: active.via_qr !== undefined });
}

/**
 * A request unanswered for `REQUEST_UNANSWERED_CLOSE_MS` after it was asked,
 * closed inside `tx` on either side — ours (`requested_out`, as a cancel) or theirs
 * (`requested_in`, as a silent decline) — and not announced: its doors are likely dead, and a
 * close that can never be sent would wait for a door for good. Our handed doors are revoked; the
 * peer's doors we hold are kept. A requester's closed record keeps the request's reply door
 * (`reply_door`), and so answers what the peer sends for it later — an accept (`applyIncomingAccept`) or a door-bearing hand-over (`DoorKeeper.mergeHandover`) — with the
 * cancel, through the door that came with it. The expired request simply disappears, as a silent
 * decline does. Said by name.
 */
export async function expireRequestWithin(
  tx: Tx,
  deps: RelationDeps,
  peerUserId: string,
  contact: ContactBody,
): Promise<void> {
  logger.info("dm_request.expired", { gen: contact.generation, side: contact.state });
  await closeWithin(
    tx,
    deps,
    peerUserId,
    contact,
    contact.state === "requested_in" ? "declined" : "cancelled",
    { announce: false },
  );
}

/**
 * Close the relation inside `tx`: the record `closed`, the conversation
 * erased, `dm.close` through the peer's door, and the doors we handed them
 * revoked BEHIND it — a request we cancel travels through their intro door with
 * our reply door, which must still open when they read our roster through it.
 * `announce: false` is a block: nothing is said.
 */
/**
 * What a closed DM leaves in the record. A peer who is still a co-member of a
 * private group (`via_groups`) stays reachable: the record becomes
 * `co_member` in a NEW generation (a same-generation `co_member` would lose the
 * merge to `active`), names no conversation, and keeps its doors, which the
 * group still uses. Any other peer is `closed`, its doors revoked.
 */
export function closedRecord(
  peerUserId: string,
  contact: ContactBody,
  at: number,
): { next: ContactBody; keepsDoors: boolean } {
  if (contact.via_groups?.length) {
    // The co-member record is a relation of this account's alone: no requester's number rides it.
    const { wire_gen: _wire, ended_conv: _before, ...rest } = contact;
    // It names the DM it ends (review fixes 5/6): the merge holds it as that DM's end over every
    // copy of the DM, and a sibling erases that DM and no other.
    // MUTATION: not named — a sibling's copy of the DM laid at a generation at or above this
    //   one undoes the close, and the co-member record ends nothing on a sibling.
    const ended = isCoMemberConversationId(contact.conversation_id)
      ? contact.ended_conv
      : contact.conversation_id;
    return {
      next: {
        ...rest,
        state: "co_member",
        generation: contact.generation + 1,
        conversation_id: coMemberConversationId(peerUserId),
        state_at: at,
        ...(ended !== undefined ? { ended_conv: ended } : {}),
      },
      keepsDoors: true,
    };
  }
  return { next: { ...contact, state: "closed", state_at: at }, keepsDoors: false };
}

/**
 * A contact leaving `active` with its doors kept (it stays a co-member, `closedRecord`) can ring no
 * more: every open door we handed it is silenced in the transaction that moves it,
 * or those doors ring for the rest of their week. Doors that are revoked need no silence.
 */
export async function silenceLeftContact(
  tx: Tx,
  deps: Pick<RelationDeps, "doors"> & { now?: () => number },
  contact: ContactBody,
  keepsDoors: boolean,
): Promise<void> {
  if (contact.state !== "active" || !keepsDoors) return;
  const nowMin = Math.floor(nowOf(deps) / 60_000);
  const open = contact.doors_to_peer.filter(d => d.expires_min > nowMin);
  if (open.length === 0) return;
  await deps.doors.queueRingFlagsFor(
    tx,
    open.map(d => ({ doorId: d.door_id, rings: false })),
  );
}

export async function closeWithin(
  tx: Tx,
  deps: RelationDeps,
  peerUserId: string,
  contact: ContactBody,
  reason: CloseReason,
  opts: { announce: boolean },
): Promise<void> {
  const at = nowOf(deps);
  const { next, keepsDoors } = closedRecord(peerUserId, contact, at);
  // What this device still had to send for the relation goes with it, before the close itself is
  // queued: a stuck accept no longer holds the close, nor the next relation's rows.
  await settleRelationRows(tx, deps, {
    peerUserId,
    conversationId: contact.conversation_id,
    handovers: !keepsDoors,
    end: "closed_here",
  });
  const before = await traceContact(tx, peerUserId);
  await deps.records.put("contact", peerUserId, next, tx);
  // This account's own close (a decline, a cancel, a delete, a block's), by name.
  logger.info("dm_close.local", {
    reason,
    announce: opts.announce,
    ...relationTraceFields(deps.doors.deviceId, before, await traceContact(tx, peerUserId)),
  });
  // MUTATION: no silence — the ex-contact keeps ringing through the pair doors.
  await silenceLeftContact(tx, deps, contact, keepsDoors);
  await eraseDm(tx, {
    selfUserId: deps.selfUserId,
    conversationId: contact.conversation_id,
    reason,
  });
  await endVerificationOf(tx, deps, peerUserId);
  if (!opts.announce) {
    // MUTATION: a co-member's doors revoked with the DM — its group messages wait for a door.
    if (!keepsDoors) await deps.doors.queueRevokeHandedTo(tx, contact);
    return;
  }
  // Closing our own unanswered request is cancelling it, whatever the tap called it (a delete of
  // the pending chat included): it travels as `dm.cancel` through the door the request went
  // through (`closeEventTypeOf`).
  // MUTATION: the tap's `deleted` sent — a delete of a pending request goes as `dm.close`, finds
  //   no contact door, and the asked phone keeps the request.
  const cancelsRequest = contact.state === "requested_out";
  const close = await queueRelationRow(tx, deps, DM_CLOSE_OP, peerUserId, {
    to_user_id: peerUserId,
    conversation_id: contact.conversation_id,
    generation: wireGeneration(contact),
    reason: cancelsRequest ? "cancelled" : reason,
  });
  if (keepsDoors) return;
  if (!cancelsRequest) {
    await deps.doors.queueRevokeHandedTo(tx, contact, { afterOutboxId: close });
    return;
  }
  // The cancel is a 0x05: its receiver judges its sender by reading our roster through the reply
  // door the cancel carries (the newest door handed them, the request's). A revoke behind the
  // cancel lands as soon as the cancel is in their mailbox, so a phone that reads it later finds
  // that door closed and drops the cancel unjudged. The reply door is left to run out (a door's
  // life) with our presence off; a crossing accept reaches us through it, and is answered
  // (`applyIncomingAccept`). Every other door handed them is revoked behind the cancel.
  // MUTATION: the reply door revoked too — an asked phone offline at the cancel drops it
  //   `sender_roster_refused` and keeps the request.
  const carrier = replyDoorOf(contact, at);
  if (carrier !== null) {
    await deps.doors.queuePresenceFlagsFor(tx, [{ doorId: carrier, show: false }]);
  }
  await deps.doors.queueRevokeHandedTo(tx, contact, {
    afterOutboxId: close,
    ...(carrier !== null ? { except: [carrier] } : {}),
  });
}

/**
 * The reply door a first contact to the peer carries (`DoorKeeper.newestHandedDoorToken`'s rule):
 * the newest unexpired door handed them, or null.
 */
function replyDoorOf(contact: ContactBody, atMs: number): string | null {
  const nowMin = Math.floor(atMs / 60_000);
  const d = [...contact.doors_to_peer]
    .filter(h => h.expires_min > nowMin)
    .sort((a, b) => b.handed_at - a.handed_at)[0];
  return d ? d.door_id : null;
}

export { readContact };
