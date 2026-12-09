/**
 * What package C3 registers into C1's delivery plane:
 * the planners of the relation rows (`dm.request`, `dm.accept`, `dm.close`,
 * `dm.control`) and the appliers of the relation events (`dm.request`,
 * `dm.accept`, `dm.close`, `door.handover`).
 *
 * A planner only says what a row deposits and to whom: the scheduler seals each
 * deposit for one device, just in time, through the door the DoorKeeper gives it
 * (`DoorSource`). An applier runs inside the pipeline's per-deposit transaction,
 * after the open and the certificate check, with the sender as the certificate
 * names it.
 */
import { applyPrivacyExempt, applyTierChanged } from "@/core/use-cases/dm/contactSignals";
import type { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import type {
  ControlRead,
  DepositParked,
  DmEventType,
  DmRegistrar,
  DmRowPlanner,
  OpenedControlFields,
  OpenedDmEvent,
  OwnSeal,
} from "./interfaces";
import { DmRowUnsettleableError } from "./interfaces";
import { DM_EVENT_SUITE } from "@/data/crypto/v2/dmEvent";
import { releaseContactWaits } from "@/data/repositories/DepositWaitingRepository";

/**
 * C2's catalogue as the relations frame their events: an event body to
 * its bound plaintext (`encodeDmControl` / `encodeDmControlBytes`).
 */
export interface DmEventCodec {
  /** A control whose payload is JSON: its `event_id` is part of it. */
  encode(type: DmEventType, payload: { event_id: string } & Record<string, unknown>): Uint8Array;
  /**
   * A control whose payload is a format of its own, carried as bytes under its
   * DM label (the profile mail, the signed retry request).
   */
  encodeBytes(
    type: DmEventType,
    e: { eventId: string; conversationId: string | null; inner: Uint8Array },
  ): Uint8Array;
}

/** The byte-carrying part of a control read. */
export type ByteControlBody = Pick<ControlRead, "inner" | "plaintext" | "suite">;
import type { ProfileDistribution } from "@/infrastructure/profile/ProfileDistribution";
import {
  depositTypeOfKind,
  PROFILE_MAIL_KINDS,
  profileMailKindOfDeposit,
  profileMailOfClosedRow,
  type ProfileMailKind,
} from "@/infrastructure/profile/profileMail";
import {
  isSessionConfirmPlaintext,
  sessionConfirmPlaintext,
} from "@/core/use-cases/session/sessionConfirm";
import {
  DM_CONTROL_OP,
  readContact,
  type DoorHandoverBody,
  type DoorKeeper,
  isHandedDoor,
} from "./doorKeeper";
import { GROUP_CONTROL_OP } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { applyIncomingRequest, type IncomingRequestDeps } from "@/core/use-cases/dm/requestDm";
import { applyIncomingAccept } from "@/core/use-cases/dm/acceptDm";
import { applyIncomingCancel, applyIncomingClose } from "@/core/use-cases/dm/closeDm";
import {
  applyAccountVanishing,
  type HeldRosters,
  type VanishedMembersPort,
} from "@/core/use-cases/dm/peerVanished";
import {
  applyWallets,
  applyWalletsWant,
  walletsAnswerVersion,
  type OwnWalletFacts,
} from "@/core/use-cases/wallets/contactWallets";
import {
  contactRetryRequestOf,
  settleContactRetryRequest,
  type RetryRequestPayload,
} from "@/infrastructure/sync/retryRequests";
import { RETRY_DECLINE_DEPOSIT, RETRY_RESEND_DEPOSIT } from "@/infrastructure/sync/retryAnswers";
import {
  landDeclineDeposit,
  landResendDeposit,
  type LandResendDepositDeps,
} from "@/core/use-cases/messages/landResends";
import type { MessageRetryRepository } from "@/data/repositories/MessageRetryRepository";
import {
  answerRetryDeposit,
  type AnswerRetryDepositDeps,
} from "@/core/use-cases/messages/answerRetries";
import type { BoundBody } from "@/data/crypto/v2/boundPlaintext";
import {
  closedRecord,
  closeEventTypeOf,
  DM_ACCEPT_OP,
  DM_CLOSE_OP,
  DM_REQUEST_OP,
  eraseDm,
  relationTraceFields,
  traceContact,
  type DmRequestBody,
} from "@/core/use-cases/dm/dmRelation";

export class DmRowPayloadMalformedError extends DmRowUnsettleableError {
  constructor(op: string, detail: string) {
    super(op, `dm-row-payload-malformed: ${detail}`);
    this.name = "DmRowPayloadMalformedError";
  }
}

interface RowPayload {
  type?: unknown;
  peer_user_id?: unknown;
  event_id?: unknown;
  own_copy?: unknown;
  body?: unknown;
  /** A device-bound control (profile mail, session confirm, retries): its one recipient device. */
  to_device_id?: unknown;
}

const OP_EVENT: Record<string, DmEventType> = {
  [DM_REQUEST_OP]: "dm.request",
  [DM_ACCEPT_OP]: "dm.accept",
  [DM_CLOSE_OP]: "dm.close",
};

/** `dm.control` types this package queues; the others' are registered by theirs. */
const CONTROL_TYPES: ReadonlySet<DmEventType> = new Set<DmEventType>([
  "door.handover",
  "privacy.exempt",
  "tier.changed",
  "wallets.want",
  "handover.taken",
  "handover.groups",
  // A part of the account's history keys (its applier: `archiveKeysDelivery.ts`).
  "archive.keys",
  "wallets",
  "account.vanishing",
  "profile.grant",
  "profile.want",
  "profile.changed",
  "profile.keys",
  "session.confirm",
  "retry.request",
  "retry.resend",
  "retry.decline",
  // A file's fetch caps (their appliers: `capsWant.ts`, registered beside).
  "attachment.caps-want",
  "attachment.caps",
  // An own device's missed calls seen (its applier: `callsSeenDelivery.ts`, registered beside).
  "calls.seen",
  // A ring an own device answered or declined (its applier: `ownRingWordDelivery.ts`).
  "call.ring-word",
]);

function readRow(row: OutboxRow): {
  type: DmEventType;
  peer: string;
  eventId: string;
  ownCopy: boolean;
  body: unknown;
  toDeviceId?: string;
} {
  let p: RowPayload;
  try {
    p = JSON.parse(row.payload) as RowPayload;
  } catch {
    throw new DmRowPayloadMalformedError(row.op, "not JSON");
  }
  // A group's retry request is a `grp.control` row of the same shape: the
  // contact planner reads it for the `retry.*` types and no other (the group's own
  // controls have their own planners behind the same op's router).
  const isControl = row.op === DM_CONTROL_OP || row.op === GROUP_CONTROL_OP;
  // A close of our own unanswered request travels as `dm.cancel` (`closeEventTypeOf`).
  const type = isControl
    ? (p.type as DmEventType)
    : row.op === DM_CLOSE_OP
      ? closeEventTypeOf(p.body)
      : OP_EVENT[row.op];
  if (
    !type ||
    (isControl && !CONTROL_TYPES.has(type)) ||
    (row.op === GROUP_CONTROL_OP && !String(type).startsWith("retry."))
  ) {
    throw new DmRowPayloadMalformedError(row.op, "type");
  }
  if (typeof p.peer_user_id !== "string" || p.peer_user_id === "")
    throw new DmRowPayloadMalformedError(row.op, "peer_user_id");
  if (typeof p.event_id !== "string" || !/^[0-9a-f]{32}$/.test(p.event_id))
    throw new DmRowPayloadMalformedError(row.op, "event_id");
  if (typeof p.own_copy !== "boolean") throw new DmRowPayloadMalformedError(row.op, "own_copy");
  if (
    p.to_device_id !== undefined &&
    (typeof p.to_device_id !== "string" || p.to_device_id === "")
  ) {
    throw new DmRowPayloadMalformedError(row.op, "to_device_id");
  }
  return {
    type,
    peer: p.peer_user_id,
    eventId: p.event_id,
    ownCopy: p.own_copy,
    body: p.body,
    toDeviceId: p.to_device_id as string | undefined,
  };
}

export interface ContactDeliveryDeps extends IncomingRequestDeps {
  codec: DmEventCodec;
  doors: DoorKeeper;
  /** Opens a row's `self_sealed` bytes at the plan step (profile mail). */
  ownSeal: Pick<OwnSeal, "open">;
  /** Whether the account's history is readable now (the device unlocked). */
  historyOpen: () => boolean;
  /** Where a profile grant, want, notice or key bundle lands. */
  profile: Pick<
    ProfileDistribution,
    | "receive"
    | "mailRefused"
    | "mailSent"
    | "handoverRefused"
    | "receiveHandoverGroups"
    | "receiveHandoverTaken"
  >;
  /** The contacts' rosters this device holds verified: an `account.vanishing` is judged under them. */
  rosters: HeldRosters;
  /** A verified vanish's removal from the private groups that list the account. */
  vanishedMembers: VanishedMembersPort;
  /** What this account's own wallet answer depends on. */
  wallets: OwnWalletFacts;
  /** The DM class of retries between contacts. */
  retry: ContactRetryDeps;
  /** Where a contact's DM exceptions are kept (its exception row, `privacy.exempt`). */
  privacyExceptions: Pick<ConversationPrivacyExceptionRepository, "findInTx" | "upsertFromSync">;
  /** Drop what this device holds of an account's tier (`tier.changed`: its door is asked again). */
  forgetTier(userId: string): void;
}

/** What a contact's retry needs on the delivery plane. */
export interface ContactRetryDeps {
  /**
   * Sign a request as its row is planned (`signRetryRequestDeposit`): the inner
   * bytes of its `retry.request` deposit.
   */
  signRequest(payload: RetryRequestPayload): Promise<Uint8Array>;
  /** The landing of a resent body or a decline, in the pipeline's transaction. */
  landing: LandResendDepositDeps;
  /** The judgement of a contact's request, in the pipeline's transaction. */
  answering: AnswerRetryDepositDeps;
  /** Answers were queued: a nudge to the scheduler after the commit. */
  answered(): void;
  /** Where a request's rows go when its deposits settle (`settleContactRetryRequest`). */
  retries: Pick<MessageRetryRepository, "hold" | "refuse">;
  /**
   * A retry closed (landed or declined): what a full backlog held may be asked
   * for again. A nudge after the commit, never awaited in the transaction.
   */
  closed(): void;
}

const DECLINE_WORDS: ReadonlySet<string> = new Set(["superseded", "unavailable"]);

/** A row body that holds its bytes under this device's own seal. */
function selfSealedOf(row: OutboxRow, body: unknown): string {
  const sealed = (body as { self_sealed?: unknown } | null)?.self_sealed;
  if (typeof sealed !== "string" || sealed === "")
    throw new DmRowPayloadMalformedError(row.op, "self_sealed");
  return sealed;
}

/** The bound plaintext of a row's event, by its type. */
async function eventBytes(
  deps: ContactDeliveryDeps,
  row: OutboxRow,
  r: { type: DmEventType; eventId: string; body: unknown },
): Promise<Uint8Array> {
  // The confirm keeps the label its format already had, content-free.
  // The plan form names `DM_EVENT_SUITE`; the seal names its session's.
  if (r.type === "session.confirm") return sessionConfirmPlaintext(DM_EVENT_SUITE);
  // A contact's retry request, signed now — once, at the plan; the scheduler
  // keeps these bytes for every seal of it.
  if (r.type === "retry.request") {
    const request = contactRetryRequestOf({ type: r.type, body: r.body });
    if (!request) throw new DmRowPayloadMalformedError(row.op, "retry.request");
    const inner = await deps.retry.signRequest(request);
    return deps.codec.encodeBytes(r.type, {
      eventId: r.eventId,
      conversationId: request.conversation_id,
      inner,
    });
  }
  // A resend IS a message body (purpose resend-*), the event itself:
  // kept under this device's seal until now, sealed for that device when sent.
  if (r.type === RETRY_RESEND_DEPOSIT) return deps.ownSeal.open(selfSealedOf(row, r.body));
  // Profile mail: made and sealed under this device's key at the enqueue
  // (profileMail.ts), opened here, framed as bytes under its DM label.
  if (profileMailKindOfDeposit(r.type) !== null) {
    const inner = await deps.ownSeal.open(selfSealedOf(row, r.body));
    return deps.codec.encodeBytes(r.type, { eventId: r.eventId, conversationId: null, inner });
  }
  // A part of the history keys: encoded and sealed under this device's key in the hand-over's
  // transaction (`queueArchiveKeyPackage`), opened here, framed as bytes under its DM label.
  if (r.type === "archive.keys") {
    const inner = await deps.ownSeal.open(selfSealedOf(row, r.body));
    return deps.codec.encodeBytes(r.type, { eventId: r.eventId, conversationId: null, inner });
  }
  return deps.codec.encode(r.type, { ...(r.body as Record<string, unknown>), event_id: r.eventId });
}

/**
 * The JSON payload of a control as C2's decode hands it (`ControlRead.fields`),
 * or null when the event carried none (a byte-framed control under a JSON
 * control's type is malformed for its applier, and is named so there).
 */
export function controlFields(body: unknown): Record<string, unknown> | null {
  const fields = (body as Partial<ControlRead> | null)?.fields;
  return fields && typeof fields === "object" ? fields : null;
}

/** The event with its body read as its JSON fields, for the relation appliers. */
const withFields = (e: OpenedDmEvent): OpenedControlFields => ({
  ...e,
  body: controlFields(e.body),
});

/**
 * The contacts' planner. Exported because `grp.control` has ONE planner slot, held by
 * the sender-key carrier's router, and the router hands the `retry.*` types of a group
 * request back to this planner (`groupControlOthers`).
 */
export function contactRowPlanner(deps: ContactDeliveryDeps): DmRowPlanner {
  return planner(deps);
}

function planner(deps: ContactDeliveryDeps): DmRowPlanner {
  return {
    async plan(row: OutboxRow, _tx: Tx) {
      const r = readRow(row);
      return {
        event: {
          type: r.type,
          eventId: r.eventId,
          conversationId: row.conversation_id ?? undefined,
          body: await eventBytes(deps, row, r),
        },
        // A control addressed to this account itself goes to its OTHER devices
        // alone (a device added later asks a sibling for a file's caps).
        peers: r.peer === deps.selfUserId ? [] : [r.peer],
        ownCopy: r.ownCopy || r.peer === deps.selfUserId,
        ...(r.toDeviceId ? { toDevice: { userId: r.peer, deviceId: r.toDeviceId } } : {}),
      };
    },
    async onPeerJobsSettled(
      row: OutboxRow,
      outcome: "sent" | "refused" | "parked",
      tx: Tx,
      refusal?: string,
    ) {
      const r = readRow(row);
      if (r.type === "retry.request") {
        const request = contactRetryRequestOf({ type: r.type, body: r.body });
        if (!request) throw new DmRowPayloadMalformedError(row.op, "retry.request");
        const rows = await settleContactRetryRequest(
          request.request_id,
          outcome,
          deps.retry.retries,
          new Date().toISOString(),
          tx,
        );
        logger.info("retry.contact_request_settled", { outcome, rows });
        return;
      }
      if (row.op === DM_REQUEST_OP) {
        // The friend QR's screen follows its request until it has left this phone:
        // sent (in their mailbox), parked (sent again at the next start) or refused.
        tx.emit("dm_request_settled", {
          outboxId: row.outbox_id,
          conversationId: (r.body as DmRequestBody).conversation_id,
          outcome,
        });
      }
      if (outcome === "sent") {
        // A door-bearing hand-over landed: the refusals in a row end.
        // MUTATION: not told — one refusal long ago keeps every later refusal at an epoch's wait.
        if (row.op === DM_CONTROL_OP && r.type === "door.handover" && !r.ownCopy) {
          const handover = parseHandover(r.body);
          if (!handover) throw new DmRowPayloadMalformedError(row.op, "door.handover");
          if (handover.doors.length > 0) await deps.doors.handoverLanded(tx, r.peer, handover);
          return;
        }
        // This device's ask for its root reached a sibling's mailbox: a fact of the hand-over
        // notice ("waiting"), recorded in this settling transaction.
        const mail = profileMailOfClosedRow(row);
        if (mail) await deps.profile.mailSent(mail, tx);
        return;
      }
      if (outcome === "parked") {
        // A parked hand-over no longer holds the contact's next one.
        // MUTATION: not told — its door reads as awaiting its seal until it runs out.
        if (row.op === DM_CONTROL_OP && r.type === "door.handover" && !r.ownCopy) {
          const handover = parseHandover(r.body);
          if (!handover) throw new DmRowPayloadMalformedError(row.op, "door.handover");
          if (handover.doors.length > 0) await deps.doors.handoverParked(tx, r.peer, handover);
        }
        return;
      }
      logger.warn("dm_relation.refused", { op: row.op, type: r.type });
      // A hand-over no copy of which was taken: its door is taken back and the
      // refusal stamped, in this settling transaction, so the door pass hands another after the
      // rotation interval instead of counting a door nobody holds.
      // MUTATION: nothing done — the refused door reads as handed, and the peer is left without a
      //   door of ours until the next epoch.
      if (row.op === DM_CONTROL_OP && r.type === "door.handover" && !r.ownCopy) {
        const handover = parseHandover(r.body);
        if (!handover) throw new DmRowPayloadMalformedError(row.op, "door.handover");
        // The refusal's name goes with it: one that names the hand-over itself waits an epoch.
        await deps.doors.handoverRefused(tx, r.peer, handover, refusal);
        return;
      }
      // A hand-over's count or history keys no device of ours could take yet: the debt is put
      // back, and the next hand-over is a new package, complete on its own.
      // MUTATION: the keys left out — a refused package is lost, and the new device asks for
      //   every key one want at a time.
      if ((r.type === "handover.groups" || r.type === "archive.keys") && r.toDeviceId) {
        await deps.profile.handoverRefused(
          r.toDeviceId,
          tx,
          r.type === "archive.keys" ? "keys" : "groups",
        );
        return;
      }
      // Profile mail no device of theirs will take: its record goes with the row, in this
      // transaction (the scheduler's `refuseRow`), so the next thing that owes it sends again.
      const mail = profileMailOfClosedRow(row);
      if (mail) {
        // The refusal's name goes with it: only a placement verdict settles the device.
        // MUTATION: dropped — no grant refused at its plan is ever settled, the per-event loop.
        await deps.profile.mailRefused(mail, tx, refusal);
        return;
      }
      if (row.op !== DM_REQUEST_OP) return;
      // Every device of theirs refused the request (each for its own named
      // reason, on the jobs): the request does not stand.
      await closeRequestThatDidNotStand(deps, row, tx);
    },
  };
}

/**
 * A `dm.request` of this device that does not stand — every device of the peer refused it, or
 * it never left this phone (the profile publish it waited behind was refused for good:
 * PARENT_FAILED) — closed as a cancel would close it, without a close to send, in the caller's
 * transaction. Nothing when the relation has moved on since (another request, an answer).
 * Returns whether it closed one.
 */
export async function closeRequestThatDidNotStand(
  deps: Pick<ContactDeliveryDeps, "records" | "doors" | "selfUserId">,
  row: OutboxRow,
  tx: Tx,
): Promise<boolean> {
  if (row.op !== DM_REQUEST_OP) return false;
  const r = readRow(row);
  const contact = await readContact(tx, r.peer);
  const body = r.body as DmRequestBody;
  if (
    !contact ||
    contact.conversation_id !== body.conversation_id ||
    contact.state !== "requested_out"
  )
    return false;
  // A co-member stays one: its record keeps the doors the group goes
  // through (`closedRecord`, as every close of a co-member's DM).
  // MUTATION: `closed` whatever the record — a refused request to a co-member
  // revokes the pair doors, and the group's messages to them wait for a door.
  const { next, keepsDoors } = closedRecord(r.peer, contact, Date.now());
  await deps.records.put("contact", r.peer, next, tx);
  await eraseDm(tx, {
    selfUserId: deps.selfUserId,
    conversationId: contact.conversation_id,
    reason: "cancelled",
  });
  if (!keepsDoors) await deps.doors.queueRevokeHandedTo(tx, contact);
  return true;
}

function parseHandover(body: unknown): DoorHandoverBody | null {
  const b = body as Partial<DoorHandoverBody> | null;
  if (
    !b ||
    !Array.isArray(b.doors) ||
    // A hand-over carries one door: this device's new one (with its ring key), or none
    // beside the intro door (one control per door).
    b.doors.length > 1 ||
    // A hand-over of no door carries the intro door, or is a statement: the door of
    // ours the sender holds, `holds_door`, and nothing else of a door.
    (b.doors.length === 0 && b.intro === undefined && b.holds_door === undefined) ||
    !b.doors.every(isHandedDoor) ||
    (b.ring_key !== undefined &&
      !(
        typeof b.ring_key === "object" &&
        b.ring_key !== null &&
        Object.keys(b.ring_key).sort().join(",") === "generation,key" &&
        typeof b.ring_key.key === "string" &&
        /^[A-Za-z0-9+/]{43}=$/.test(b.ring_key.key) &&
        Number.isInteger(b.ring_key.generation) &&
        b.ring_key.generation >= 0
      )) ||
    (b.intro !== undefined && !isHandedDoor(b.intro)) ||
    // The door of ours the sender names as held: a door id, nothing else.
    (b.holds_door !== undefined &&
      !(typeof b.holds_door === "string" && /^[0-9a-f]{32}$/.test(b.holds_door))) ||
    // When the sender said it: an instant, nothing else.
    (b.said_at !== undefined && !(Number.isSafeInteger(b.said_at) && b.said_at >= 0))
  ) {
    return null;
  }
  return b as DoorHandoverBody;
}

/** A `retry.decline` body, or null when it is not one. */
function parseDecline(fields: Record<string, unknown> | null): {
  conversation_id: string;
  reason: string;
  items: Array<{ message_id: string; version_id: string }>;
} | null {
  if (!fields) return null;
  const { conversation_id, reason, items } = fields;
  if (
    typeof conversation_id !== "string" ||
    typeof reason !== "string" ||
    !DECLINE_WORDS.has(reason) ||
    !Array.isArray(items) ||
    items.length < 1 ||
    !items.every(
      (i: unknown) =>
        typeof (i as { message_id?: unknown })?.message_id === "string" &&
        typeof (i as { version_id?: unknown })?.version_id === "string",
    )
  ) {
    return null;
  }
  return {
    conversation_id,
    reason,
    items: items as Array<{ message_id: string; version_id: string }>,
  };
}

/**
 * A contact-only event (`contactStanding`) from a peer that is not an active contact, said by
 * name. The party this account ASKED, ahead of its own accept, is "not yet": the event is kept
 * (`contact-pending`) and applied again when that accept is applied; a relation that ends
 * instead refuses it here, by name, at that apply. Anyone else is refused at once, as ever.
 * ONE rule for every such event. One event is kept per sender and type, the
 * newest (`takeContactSlot`): `version` is the event's own order where it carries one (`wallets`).
 * MUTATION: refused while awaiting the accept — the early `wallets` is dropped for good.
 */
function notActive(
  type: DmEventType,
  outcome: "not-a-contact" | "awaiting-accept",
  version: number | null = null,
): DepositParked | undefined {
  if (outcome === "awaiting-accept") {
    logger.info("dm_event.awaits_accept", { type });
    return { park: "contact-pending", contactSlot: { type, version } };
  }
  logger.warn("dm_event.not_permitted", { type });
  return undefined;
}

/** Register C3's planners and appliers with C1's scheduler and pipeline. */
export function registerContactDelivery(reg: DmRegistrar, deps: ContactDeliveryDeps): void {
  const plan = planner(deps);
  reg.registerDmOp(DM_REQUEST_OP, plan);
  reg.registerDmOp(DM_ACCEPT_OP, plan);
  reg.registerDmOp(DM_CLOSE_OP, plan);
  reg.registerDmOp(DM_CONTROL_OP, plan);

  // Each relation line says this device, the record, the event's generation and the record's
  // state and generation before and after the apply: one Metro stream carries several
  // phones, and a line that names neither cannot be attributed. No user id.
  const traced = async <O>(
    line: string,
    e: OpenedDmEvent,
    tx: Tx,
    apply: (f: OpenedControlFields) => Promise<O>,
  ): Promise<void> => {
    const fields = withFields(e);
    const body = fields.body as { to_user_id?: unknown; generation?: unknown } | null;
    const peer = e.sender.userId === deps.selfUserId ? body?.to_user_id : e.sender.userId;
    const before =
      typeof peer === "string"
        ? await traceContact(tx, peer)
        : { record: null, state: null, gen: null };
    const outcome = await apply(fields);
    const after = typeof peer === "string" ? await traceContact(tx, peer) : before;
    logger.info(line, {
      outcome,
      own: e.sender.userId === deps.selfUserId,
      event_gen: typeof body?.generation === "number" ? body.generation : null,
      ...relationTraceFields(deps.doors.deviceId, before, after),
    });
  };
  reg.registerDmEvent("dm.request", {
    apply: (e: OpenedDmEvent, tx: Tx) =>
      traced("dm_request.applied", e, tx, f => applyIncomingRequest(f, tx, deps)),
  });
  reg.registerDmEvent("dm.accept", {
    apply: (e, tx) =>
      traced("dm_accept.applied", e, tx, async f => {
        const outcome = await applyIncomingAccept(f, tx, deps);
        // The relation this account asked for stands now: what its peer sent ahead of the
        // accept (`contact-pending`) is due in this transaction, applied after the commit. The
        // contact record's projection releases them too, wherever the record is laid active (a
        // sibling's accept); here it is the fact the wait names, whatever records this device has.
        // MUTATION: not released — an announcement that overtook the accept waits out the round.
        if (outcome === "activated" || outcome === "duplicate") {
          await releaseContactWaits(tx, e.sender.userId, Date.now());
        }
        return outcome;
      }),
  });
  reg.registerDmEvent("dm.close", {
    apply: (e, tx) => traced("dm_close.applied", e, tx, f => applyIncomingClose(f, tx, deps)),
  });
  reg.registerDmEvent("dm.cancel", {
    apply: (e, tx) => traced("dm_cancel.applied", e, tx, f => applyIncomingCancel(f, tx, deps)),
  });
  // A confirm: the pipeline's open already settled the session (its proof rode
  // the deposit); what is left is to say that this was a confirm and
  // nothing else, as the device mail reader does.
  reg.registerDmEvent("session.confirm", {
    apply: async e => {
      const body = e.body as ByteControlBody;
      // The suite the decode checked equal to the session's.
      if (!isSessionConfirmPlaintext(body.plaintext, body.suite)) {
        logger.warn("dm_event.malformed", { type: "session.confirm" });
        return;
      }
      logger.info("session_confirm.applied", { senderDeviceId: e.sender.deviceId });
    },
  });
  for (const kind of PROFILE_MAIL_KINDS) {
    const type = depositTypeOfKind(kind as ProfileMailKind);
    reg.registerDmEvent(type, {
      apply: async (e, tx) => {
        const inner = (e.body as ByteControlBody).inner;
        if (!inner) {
          logger.warn("dm_event.malformed", { type });
          return;
        }
        // The identity the deposit's certificate proved, never the payload's claim.
        const handled = await deps.profile.receive({
          kind: kind as ProfileMailKind,
          bytes: inner,
          session: e.sender,
          selfDeviceId: deps.doors.deviceId,
          tx,
        });
        // A nudge (a profile sync, a keyring read), never awaited here: what it
        // reads it reads in its turn on the write connection's lane, behind this
        // transaction, so it sees what this one committed.
        handled.after();
        logger.info("profile_mail.applied", { type });
      },
    });
  }
  reg.registerDmEvent("account.vanishing", {
    apply: async (e, tx) => {
      const outcome = await applyAccountVanishing(e, tx, deps, controlFields(e.body));
      if (outcome === "not-permitted")
        logger.warn("dm_event.not_permitted", { type: "account.vanishing" });
      else if (outcome === "malformed")
        logger.warn("dm_event.malformed", { type: "account.vanishing" });
      else if (outcome === "credential-unknown")
        logger.warn("dm_event.credential_unknown", { type: "account.vanishing" });
      else if (outcome === "already-applied")
        logger.info("peer_vanish.already_applied", { via: "deposit" });
      else logger.info("peer_vanish.applied", { via: "deposit", outcome });
    },
  });
  // A contact's exceptions for the DM, kept as its exception row.
  reg.registerDmEvent("privacy.exempt", {
    apply: async (e, tx) => {
      const outcome = await applyPrivacyExempt(withFields(e), tx, deps, controlFields(e.body));
      if (outcome === "not-a-contact")
        logger.warn("dm_event.not_permitted", { type: "privacy.exempt" });
      else if (outcome === "malformed")
        logger.warn("dm_event.malformed", { type: "privacy.exempt" });
      else logger.info("privacy_exempt.applied", { outcome });
    },
  });
  // A contact's tier moved; its door is asked again at the next read.
  reg.registerDmEvent("tier.changed", {
    apply: async (e, tx) => {
      const outcome = await applyTierChanged(withFields(e), tx, deps);
      if (outcome !== "forgotten") return notActive("tier.changed", outcome);
      logger.info("tier_changed.applied", {});
    },
  });
  // An own device took this device's ask up: the arrival's profile row waits for it, and names it
  // as a device to open only if the root is still missing after the silent window. Only this
  // account's own word counts: the handler refuses any other sender (`not-own`, checked against
  // the certificate's proved sender in `receiveHandoverTaken`). An older build
  // does not know the label: its opener refuses it `DM_EVENT_UNKNOWN_LABEL`, the deposit is acked
  // and dropped with a warning (`mailbox.deposit_refused`). Nothing else.
  reg.registerDmEvent("handover.taken", {
    apply: async (e, tx) => {
      const outcome = await deps.profile.receiveHandoverTaken(e.sender, tx);
      if (outcome === "not-own") logger.warn("dm_event.not_permitted", { type: "handover.taken" });
      else logger.info("handover.taken_received", { outcome });
    },
  });
  // An own device's hand-over says how many groups it carried; the notice on this
  // device completes once it holds that many (the sender rule `own-devices` admits only ours).
  reg.registerDmEvent("handover.groups", {
    apply: async (e, tx) => {
      const outcome = await deps.profile.receiveHandoverGroups(e.sender, controlFields(e.body), tx);
      if (outcome === "not-own") logger.warn("dm_event.not_permitted", { type: "handover.groups" });
      else if (outcome === "malformed")
        logger.warn("dm_event.malformed", { type: "handover.groups" });
      else logger.info("handover.groups_received", {});
    },
  });
  // A contact asks for our addresses; a contact answers with theirs.
  reg.registerDmEvent("wallets.want", {
    apply: async (e, tx) => {
      const outcome = await applyWalletsWant(e, tx, { ...deps, own: deps.wallets });
      if (outcome === "not-a-contact" || outcome === "awaiting-accept")
        return notActive("wallets.want", outcome);
      // The primary answers for the account; a want answered within its window is not again.
      if (outcome === "answered") logger.info("wallets.answered", {});
      else logger.info("wallets.want_not_answered", { reason: outcome });
    },
  });
  reg.registerDmEvent("wallets", {
    apply: async (e, tx) => {
      const outcome = await applyWallets(e, tx, deps, controlFields(e.body));
      if (outcome === "not-a-contact" || outcome === "awaiting-accept")
        return notActive("wallets", outcome, walletsAnswerVersion(controlFields(e.body)));
      if (outcome === "malformed") logger.warn("dm_event.malformed", { type: "wallets" });
      else if (outcome === "stored") logger.info("wallets.stored", {});
      // "address-own" is said by the applier.
    },
  });
  // A contact's device asks this one to send again what it could not open.
  reg.registerDmEvent("retry.request", {
    apply: async (e, tx) => {
      const inner = (e.body as ByteControlBody | null)?.inner;
      if (!inner) {
        logger.warn("dm_event.malformed", { type: "retry.request" });
        return;
      }
      // A resend is this device's own copy, history: while the device is
      // locked it cannot be read, so the request is kept (its session already stepped) and
      // answered at the unlock — the page goes on, a mailbox never waits on it.
      if (!deps.historyOpen()) {
        logger.info("retry.request_locked", { via: "deposit" });
        return { park: "history-locked" };
      }
      const now = Date.now();
      const outcome = await answerRetryDeposit(
        tx,
        {
          inner,
          sender: e.sender,
          ...(e.senderCredential ? { senderCredential: e.senderCredential } : {}),
        },
        { nowIso: new Date(now).toISOString(), nowMs: now },
        deps.retry.answering,
      );
      if (outcome.kind === "not-answered") {
        logger.warn("retry.request_not_answered", { via: "deposit", why: outcome.why });
        return;
      }
      if (outcome.kind === "refused")
        logger.warn("retry.request_refused", { via: "deposit", why: outcome.why });
      else logger.info("retry.answered", { via: "deposit", ...outcome });
      deps.retry.answered();
    },
  });
  // A contact's device sent again what this device could not open, or
  // said it will not.
  reg.registerDmEvent(RETRY_RESEND_DEPOSIT, {
    apply: async (e, tx) => {
      const bound = (e.body as { bound?: BoundBody } | null)?.bound;
      if (!bound) {
        logger.warn("dm_event.malformed", { type: RETRY_RESEND_DEPOSIT });
        return;
      }
      const outcome = await landResendDeposit(
        tx,
        { bound, sender: e.sender },
        { nowIso: new Date().toISOString() },
        deps.retry.landing,
      );
      if (outcome.kind === "landed") deps.retry.closed();
      else logger.info("retry.resend_dropped", { via: "deposit", why: outcome.why });
    },
  });
  reg.registerDmEvent(RETRY_DECLINE_DEPOSIT, {
    apply: async (e, tx) => {
      const body = parseDecline(controlFields(e.body));
      if (!body) {
        logger.warn("dm_event.malformed", { type: RETRY_DECLINE_DEPOSIT });
        return;
      }
      const closed = await landDeclineDeposit(
        tx,
        body,
        e.sender,
        { nowIso: new Date().toISOString() },
        deps.retry.landing,
      );
      if (closed > 0) deps.retry.closed();
      logger.info("retry.declined_by_sender", { via: "deposit", closed });
    },
  });
  reg.registerDmEvent("door.handover", {
    apply: async (e, tx) => {
      if (e.sender.userId === deps.selfUserId) {
        logger.warn("dm_event.not_permitted", { type: "door.handover", reason: "own_device" });
        return;
      }
      const body = parseHandover(controlFields(e.body));
      if (!body) {
        logger.warn("dm_event.malformed", { type: "door.handover" });
        return;
      }
      const outcome = await deps.doors.mergeHandover(tx, e.sender, body);
      logger.info("door_handover.applied", { outcome });
    },
  });
}
