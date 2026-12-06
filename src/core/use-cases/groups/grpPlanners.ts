/**
 * The content plane of a PRIVATE group on the delivery plane: the
 * planners of `grp.send`, `grp.edit`, `grp.delete`, `grp.react`, `grp.pin`
 * and `grp.receipt`, the twins of `core/use-cases/dm/*`.
 *
 * ONE CHAIN STEP PER ACT, N OUTER WRAPS. The plan builds the act's
 * plaintext exactly as a DM's plan does (the bound body, a labelled control),
 * with the group encoders (`groupEvent.ts`), then asks C3's sender-key adapter
 * to seal it ONCE under this device's chain (`GroupBodySealer.seal`: the chain
 * steps, the epoch is minted first when the head moved). What it hands the
 * scheduler is that one group payload; each member's deposit only wraps it.
 * The planner's transaction commits the chain step and the payload kept on the
 * row together, so a plan that runs twice (a rollback, the app dying) finds the
 * payload there and steps nothing.
 *
 * RECIPIENTS ARE THE HEAD'S: ACCEPTED members of the verified
 * chain head, minus this account. A message reaches nobody who was not a member
 * when it was sent — the join floor by construction. AN EDIT IS ABOUT AN OLDER
 * MESSAGE and carries its whole new text: it goes only to those of them who could
 * have been sent the original (`followUpReach`, judged on the log rev the original
 * was sealed at, `messages.log_rev`), and to nobody when this device cannot prove
 * where that was (`EDIT_POSITION_UNKNOWN`).
 *
 * A MESSAGE NAMES ITS AUTHOR. A message and an edit carry the sender's CARD
 * profile key inside the sealed body (`MessageBody.profileKey`, `ownCardKey`), so
 * a member who reads it — at once, or later from what it is owed — draws the
 * author with nothing else having to arrive. Only those two: a delete, a
 * reaction, a pin and a receipt carry none, so a member who only reads hands its
 * key to nobody by reading.
 *
 * WHAT A COPY TELLS is known here and nowhere later, because the body the
 * scheduler holds is a ciphertext: the accounts a message mentions, and whether
 * a pin pins (`DeliveryEvent.groupTell`).
 *
 * The taps that enqueue these rows (`sendMessage`, `editMessage`, ...) choose
 * the op by the conversation's crypto model and build the payloads with the
 * `grp*Payload` functions here.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  encodeGroupDeleted,
  encodeGroupMessage,
  encodeGroupPinSet,
  encodeGroupReactionSet,
  encodeGroupReceipt,
  mintGroupEventId,
} from "@/data/crypto/v2/groupEvent";
import type { MessageBody } from "@/data/crypto/v2/messageBody";
import { toHex } from "@/data/crypto/utils/encoding";
import { GroupStateUnsendableError } from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  DmRowRefusedError,
  type DeliveryEvent,
  type DmPlan,
  type GroupBodySealer,
  type GroupMembershipSource,
  type GroupRecipient,
  type GroupRowPlanner,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import { depositsRefusedReason } from "@/shared/sendFailure";
import {
  DM_DEPOSITS_REFUSED,
  DmRowMootError,
  DmRowUnreadableError,
  dmPayloadOf,
  freshDmPayloadOf,
  positionOfRow,
  str,
  type DmPlannerDeps,
} from "@/core/use-cases/dm/sendDm";
import { receiptsReachPeers } from "@/core/use-cases/dm/receiptDm";

export const GRP_SEND_OP = "grp.send";
export const GRP_EDIT_OP = "grp.edit";
export const GRP_DELETE_OP = "grp.delete";
export const GRP_REACT_OP = "grp.react";
export const GRP_PIN_OP = "grp.pin";
export const GRP_RECEIPT_OP = "grp.receipt";

/**
 * The key of a re-address (`readdressOwed.ts`): one `grp.send` per message, version
 * and owed set. Its prefix finds every re-address of a message, which a write about the message
 * (a delete above all) must not overtake: an owed member is never sent a message after its
 * delete (`pendingCreateJobOf`).
 */
export function readdressKeyPrefix(messageId: string): string {
  return `readdress:${messageId}:`;
}

export function readdressIdempotencyKey(
  messageId: string,
  versionId: string,
  owed: readonly string[],
): string {
  return `${readdressKeyPrefix(messageId)}${versionId}:${owed.join(",")}`;
}

export type GrpContentOp =
  | typeof GRP_SEND_OP
  | typeof GRP_EDIT_OP
  | typeof GRP_DELETE_OP
  | typeof GRP_REACT_OP
  | typeof GRP_PIN_OP
  | typeof GRP_RECEIPT_OP;

/**
 * An edit of a message whose log position this device cannot prove (the row names none, or
 * this device holds no membership at it): refused here, sent to nobody, the held text back.
 */
export const EDIT_POSITION_UNKNOWN = "edit-position-unknown";

/** What every group planner needs: a DM planner's deps, the chain's sealer and the head. */
export type GrpPlannerDeps = DmPlannerDeps & {
  messageRepo: DmPlannerDeps["messageRepo"] & Pick<MessageRepository, "placeLogRev">;
  groupSealer: GroupBodySealer;
  membership: GroupMembershipSource;
  /**
   * This account's card key now, read through the plan's transaction
   * (`ProfileDistribution.ownCardKey`); null while this device holds no profile
   * root, and the message then carries none.
   */
  ownCardKey: (tx: Tx) => Promise<{ epoch: number; key: Uint8Array } | null>;
};

// ── Payloads (what a tap enqueues) ──────────────────────────────────────────

export interface GrpSendPayload {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  version_id: string;
  sent_at: string;
  /** The body sealed under this device's own key — the row's `encrypted_content`. */
  self_sealed: string;
  /**
   * A RE-ADDRESS of a message to the members it is owed to (`readdressOwed.ts`):
   * the position the first send drew and the log head it was sealed at, kept, and the only
   * members it goes to. Absent on an ordinary send, which goes to the head's members.
   */
  position?: number;
  log_at?: { rev: number; entry_hash: string };
  only_users?: string[];
  readdressed?: true;
}
export const grpSendPayload = (p: GrpSendPayload): Record<string, unknown> => ({ ...p });

export interface GrpEditPayload {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  version_id: string;
  edited_at: string;
  self_sealed: string;
}
export const grpEditPayload = (p: GrpEditPayload): Record<string, unknown> => ({ ...p });

export function grpDeletePayload(p: {
  conversation_id: string;
  message_ids: string[];
  deleted_at: string;
}): Record<string, unknown> {
  return { event_id: mintGroupEventId(), ...p };
}

export function grpReactPayload(p: {
  conversation_id: string;
  message_id: string;
  user_id: string;
  reaction_id: string | null;
  emoji: string | null;
  created_at: string;
}): Record<string, unknown> {
  if ((p.reaction_id === null) !== (p.emoji === null)) {
    throw new Error("grpReactPayload: a reaction names its row and its emoji, a removal neither");
  }
  return { event_id: mintGroupEventId(), ...p };
}

export function grpPinPayload(p: {
  conversation_id: string;
  message_id: string;
  pinned: boolean;
  pin_id: string | null;
  pinned_by: string;
  pinned_at: string;
}): Record<string, unknown> {
  if (p.pinned !== (p.pin_id !== null)) {
    throw new Error("grpPinPayload: a pin names its row, an unpin none");
  }
  return { event_id: mintGroupEventId(), ...p };
}

/** `authors`: the distinct authors, others only, of what the new position newly read. */
export function grpReceiptPayload(p: {
  conversation_id: string;
  read_through: number;
  authors: string[];
}): Record<string, unknown> {
  return { event_id: mintGroupEventId(), ...p };
}

// ── Shared ──────────────────────────────────────────────────────────────────

/** The mentioned accounts a row's metadata states (`metadata.mentioned_user_ids`). */
export function mentionedOf(op: string, metadata: string | null): string[] {
  if (metadata === null) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(metadata);
  } catch {
    throw new DmRowUnreadableError(op, "the row's metadata is not JSON");
  }
  const ids = (raw as { mentioned_user_ids?: unknown } | null)?.mentioned_user_ids;
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || !ids.every(i => typeof i === "string")) {
    throw new DmRowUnreadableError(op, "mentioned_user_ids is not a list of ids");
  }
  return ids as string[];
}

async function recipientsOf(
  deps: GrpPlannerDeps,
  op: string,
  conversationId: string,
  selfUserId: string,
  tx: Tx,
): Promise<GroupRecipient[]> {
  const head = await deps.membership.head(conversationId, tx);
  if (!head) throw new DmRowUnreadableError(op, `no group state held for ${conversationId}`);
  return head.members
    .filter(m => m.accepted && m.userId !== selfUserId)
    .map(m => ({ userId: m.userId, role: m.role, joinedAtSeq: m.joinedAtSeq }));
}

function selfOf(row: OutboxRow): string {
  if (!row.user_id) throw new DmRowUnreadableError(row.op, "the row names no account");
  return row.user_id;
}

/** The plan every group content op ends in: seal once, name the recipients. */
async function planGroup(
  deps: GrpPlannerDeps,
  row: OutboxRow,
  tx: Tx,
  act: {
    type: DeliveryEvent["type"];
    eventId: string;
    conversationId: string;
    plaintext: Uint8Array;
    groupTell?: DeliveryEvent["groupTell"];
    /** Only these (a receipt goes to the authors of what was read). Absent: every recipient. */
    only?: ReadonlySet<string>;
    position?: number;
    /** A message or an edit: its chain key is kept for a retry (`group_message_keys`). */
    message?: { messageId: string; versionId: string };
    /** The log head the message is sealed at, kept with its key. */
    logAt?: { rev: number; entryHash: string };
    /** False for a re-address: this account's other devices hold the message already. */
    ownCopy?: boolean;
  },
): Promise<DmPlan> {
  const recipients = await recipientsOf(deps, row.op, act.conversationId, selfOf(row), tx);
  const sealed = await deps.groupSealer.seal(tx, {
    conversationId: act.conversationId,
    plaintext: act.plaintext,
    ...(act.message ? { message: act.message } : {}),
    ...(act.logAt ? { logAt: act.logAt } : {}),
  });
  return {
    event: {
      type: act.type,
      eventId: act.eventId,
      conversationId: act.conversationId,
      body: sealed.payload,
      ...(act.groupTell ? { groupTell: act.groupTell } : {}),
    },
    peers: recipients.map(r => r.userId).filter(u => !act.only || act.only.has(u)),
    ownCopy: act.ownCopy ?? true,
    ...(act.position !== undefined ? { position: act.position } : {}),
  };
}

/** The members a re-address is limited to (`readdressOwed.ts`); null: an ordinary row. */
function onlyUsersOf(op: string, p: Record<string, unknown>): ReadonlySet<string> | null {
  const only = p.only_users;
  if (only === undefined) return null;
  if (!Array.isArray(only) || only.length === 0 || !only.every(u => typeof u === "string")) {
    throw new DmRowUnreadableError(op, "only_users is not a list of accounts");
  }
  return new Set(only as string[]);
}

function recipientsFn(deps: GrpPlannerDeps): GroupRowPlanner["recipients"] {
  return async (row, tx) => {
    const p = dmPayloadOf(row);
    const all = await recipientsOf(
      deps,
      row.op,
      str(row.op, p, "conversation_id"),
      selfOf(row),
      tx,
    );
    const only = onlyUsersOf(row.op, p);
    return only ? all.filter(r => only.has(r.userId)) : all;
  };
}

/**
 * The members an edit of the row's message may go to: ONE answer for the scheduler's
 * `recipients` and the plan's peers, so the two never disagree (an edit refused by one and
 * sent by the other, or sent to half the members). Refused by name when the position of the
 * original is unknown here.
 */
async function editReachOf(
  deps: GrpPlannerDeps,
  op: string,
  p: Record<string, unknown>,
  tx: Tx,
): Promise<ReadonlySet<string>> {
  const messageId = str(op, p, "message_id");
  const conversationId = str(op, p, "conversation_id");
  const row = await tx.get<{ log_rev: number | null }>(
    `SELECT log_rev FROM messages WHERE message_id = ? AND conversation_id = ?`,
    [messageId, conversationId],
  );
  if (!row) throw new DmRowMootError(messageId, "message-gone");
  // MUTATION: an unknown position falls back to every member — an edit reaches a member
  //   invited after the original.
  if (row.log_rev === null) throw new DmRowRefusedError(op, EDIT_POSITION_UNKNOWN);
  const reach = await deps.membership.followUpReach(conversationId, row.log_rev, tx);
  if (reach.kind === "unknown") throw new DmRowRefusedError(op, EDIT_POSITION_UNKNOWN);
  return reach.users;
}

function editRecipientsFn(deps: GrpPlannerDeps): GroupRowPlanner["recipients"] {
  return async (row, tx) => {
    const p = dmPayloadOf(row);
    const reach = await editReachOf(deps, row.op, p, tx);
    const all = await recipientsOf(
      deps,
      row.op,
      str(row.op, p, "conversation_id"),
      selfOf(row),
      tx,
    );
    return all.filter(r => reach.has(r.userId));
  };
}

// ── the log position ───────────────────────────────────────────

/** The log head this device applied: what a message sealed now names. None: nothing to seal at. */
async function headLogAt(
  deps: GrpPlannerDeps,
  conversationId: string,
  tx: Tx,
): Promise<{ rev: number; entryHash: string }> {
  const at = await deps.membership.position(conversationId, tx);
  if (!at) throw new GroupStateUnsendableError(conversationId, "empty");
  return { rev: at.rev, entryHash: toHex(at.entryHash) };
}

/** A re-address's kept position: the head its first send was sealed at. */
function keptLogAt(op: string, p: Record<string, unknown>): { rev: number; entryHash: string } {
  const at = p.log_at as { rev?: unknown; entry_hash?: unknown } | undefined;
  if (
    !at ||
    typeof at.rev !== "number" ||
    !Number.isSafeInteger(at.rev) ||
    at.rev < 0 ||
    typeof at.entry_hash !== "string" ||
    !/^[0-9a-f]{64}$/.test(at.entry_hash)
  ) {
    throw new DmRowUnreadableError(op, "a re-address without the log position of its first send");
  }
  return { rev: at.rev, entryHash: at.entry_hash };
}

// ── grp.send / grp.edit ─────────────────────────────────────────────────────

interface MessageRow {
  deleted_at: string | null;
  content_type: string;
  reply_to_message_id: string | null;
  metadata: string | null;
}

async function planMessage(
  deps: GrpPlannerDeps,
  row: OutboxRow,
  p: Record<string, unknown>,
  tx: Tx,
  purpose: "message" | "edit",
): Promise<DmPlan> {
  const messageId = str(row.op, p, "message_id");
  const conversationId = str(row.op, p, "conversation_id");
  const msg = await tx.get<MessageRow>(
    `SELECT deleted_at, content_type, reply_to_message_id, metadata
       FROM messages WHERE message_id = ? AND conversation_id = ?`,
    [messageId, conversationId],
  );
  if (!msg) throw new DmRowMootError(messageId, "message-gone");
  if (msg.deleted_at !== null) throw new DmRowMootError(messageId, "message-deleted");
  const only = onlyUsersOf(row.op, p);
  // An edit's reach is decided before anything is drawn or stepped: a refusal leaves no trace.
  const editReach = purpose === "edit" ? await editReachOf(deps, row.op, p, tx) : null;
  const position = await positionOfRow(row, p, "position", conversationId, tx, deps);
  if (purpose === "message") await deps.messageRepo.placeAuthorPosition(messageId, position, tx);
  const own = await deps.directCrypto.openOwn(str(row.op, p, "self_sealed"));
  // The log head the message is sealed at: a re-address keeps the one its first
  // send was sealed at (what the joiner's floor judges); an ordinary send takes the head now.
  const logAt = only ? keptLogAt(row.op, p) : await headLogAt(deps, conversationId, tx);
  // The row learns where it was first sealed: what every later edit of it is judged on. Never
  // an edit's head (later than the original's, it would reach members invited since).
  // MUTATION: written for an edit too — the edit's own head is stored and the next edit
  //   reaches members invited after the original.
  if (purpose === "message" && !only) await deps.messageRepo.placeLogRev(messageId, logAt.rev, tx);
  // The author's card key, in every message and every edit — a re-address too, whose
  // reader is exactly the member that was not there for the first send. Whatever
  // this account's Ghost Trail says: nothing here asks it (`ownCardKey`).
  // MUTATION: left out — a member who joined after the author's last grant reads a
  //   message with no name on it until one of the author's phones runs.
  const profileKey = await deps.ownCardKey(tx);
  const body: MessageBody = {
    text: own.text,
    ...(own.linkPreview ? { linkPreview: own.linkPreview } : {}),
    ...(own.attachmentKeys ? { attachmentKeys: own.attachmentKeys } : {}),
    position,
    logAt,
    meta: {
      contentType: msg.content_type,
      replyToMessageId: msg.reply_to_message_id,
      metadata: msg.metadata,
    },
    ...(profileKey ? { profileKey } : {}),
  };
  const versionId = str(row.op, p, "version_id");
  const plaintext = encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: str(row.op, p, "sender_id"),
      conversationId,
      messageId,
      versionId,
      purpose,
      sentAtMs: Date.parse(str(row.op, p, purpose === "message" ? "sent_at" : "edited_at")),
      // A group body is sealed once for everyone: no per-device list.
      addressed: [],
      rosterVersions: [],
    },
    body,
  );
  return planGroup(deps, row, tx, {
    type: purpose === "message" ? "group.message.new" : "group.message.edited",
    eventId: `${messageId}:${versionId}`,
    conversationId,
    plaintext,
    message: { messageId, versionId },
    logAt,
    // A re-address goes to the owed members alone, and not to this account's other devices.
    ...(only ? { only, ownCopy: false } : {}),
    // An edit goes to the members who could read the original, and to this account's devices.
    ...(editReach ? { only: editReach } : {}),
    // A mention rings past a mute. An edit tells nothing.
    ...(purpose === "message"
      ? { groupTell: { mentioned: mentionedOf(row.op, msg.metadata) } }
      : {}),
    position,
  });
}

/**
 * A group row's outcome as the log says it: "sent" while some member's copy still waits for a
 * door is "sent-partly-awaiting-door" (the message landed with a member, not with every one).
 */
function settledName(outcome: string, copies: { awaitingDoor: number } | undefined): string {
  return outcome === "sent" && (copies?.awaitingDoor ?? 0) > 0
    ? "sent-partly-awaiting-door"
    : outcome;
}

export function grpSendPlanner(deps: GrpPlannerDeps): GroupRowPlanner {
  return {
    recipients: recipientsFn(deps),
    async plan(row, tx) {
      return planMessage(deps, row, dmPayloadOf(row), tx, "message");
    },
    async onPeerJobsSettled(row, outcome, tx, refusal, copies) {
      const p = await freshDmPayloadOf(row, tx);
      const messageId = str(row.op, p, "message_id");
      // "sent" is a member's copy landed; the others may still wait for a door, said by name.
      const said = settledName(outcome, copies);
      // A re-address settles nothing about the message: the first send already did.
      if (p.readdressed === true) {
        logger.info("grp.readdress.settled", { messageId, outcome: said });
        return;
      }
      if (outcome === "sent") await deps.messageRepo.markDmSent(messageId, tx);
      else if (outcome === "refused") {
        const reason = depositsRefusedReason(refusal, DM_DEPOSITS_REFUSED);
        await deps.messageRepo.markFailed(messageId, reason, tx);
      } else await deps.messageRepo.markParked(messageId, tx);
      logger.info("grp.send.settled", {
        messageId,
        outcome: said,
        // Absent (not a group row's "sent"): null, never a count of 0.
        awaiting_door: copies?.awaitingDoor ?? null,
      });
    },
  };
}

export function grpEditPlanner(deps: GrpPlannerDeps): GroupRowPlanner {
  return {
    recipients: editRecipientsFn(deps),
    async plan(row, tx) {
      return planMessage(deps, row, dmPayloadOf(row), tx, "edit");
    },
    async onPeerJobsSettled(row, outcome, tx, refusal, copies) {
      const p = await freshDmPayloadOf(row, tx);
      const messageId = str(row.op, p, "message_id");
      const versionId = str(row.op, p, "version_id");
      if (outcome === "sent") {
        const position = p.position;
        if (typeof position !== "number") {
          throw new DmRowUnreadableError(
            row.op,
            `${messageId}: settled without the position its plan drew`,
          );
        }
        await deps.messageRepo.markEditSynced(
          messageId,
          versionId,
          position,
          str(row.op, p, "self_sealed"),
          str(row.op, p, "edited_at"),
          tx,
        );
      } else if (outcome === "refused") {
        // Refused at the plan for its unknown position: said by that name, never as "not delivered".
        const reason =
          refusal === EDIT_POSITION_UNKNOWN
            ? refusal
            : depositsRefusedReason(refusal, DM_DEPOSITS_REFUSED);
        await deps.messageRepo.refuseEdit(messageId, versionId, reason, tx);
      } else {
        await deps.messageRepo.markEditParked(messageId, versionId, tx);
      }
      logger.info("grp.edit.settled", {
        messageId,
        outcome: settledName(outcome, copies),
        // Absent (not a group row's "sent"): null, never a count of 0.
        awaiting_door: copies?.awaitingDoor ?? null,
      });
    },
  };
}

// ── grp.delete / grp.react / grp.pin ────────────────────────────────────────

function idsOf(op: string, p: Record<string, unknown>): string[] {
  const ids = p.message_ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(i => typeof i === "string")) {
    throw new DmRowUnreadableError(op, "no message_ids");
  }
  return ids as string[];
}

export function grpDeletePlanner(deps: GrpPlannerDeps): GroupRowPlanner {
  return {
    recipients: recipientsFn(deps),
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const position = await positionOfRow(row, p, "position", conversationId, tx, deps);
      const eventId = str(row.op, p, "event_id");
      return planGroup(deps, row, tx, {
        type: "group.message.deleted",
        eventId,
        conversationId,
        plaintext: encodeGroupDeleted({
          eventId,
          conversationId,
          messageIds: idsOf(row.op, p),
          deletedAt: str(row.op, p, "deleted_at"),
          position,
        }),
        position,
      });
    },
    async onPeerJobsSettled(row, outcome, tx) {
      const p = await freshDmPayloadOf(row, tx);
      const ids = idsOf(row.op, p);
      if (outcome === "sent") {
        const position = p.position;
        if (typeof position !== "number") {
          throw new DmRowUnreadableError(row.op, "settled without the position its plan drew");
        }
        const deletedAt = str(row.op, p, "deleted_at");
        for (const id of ids) await deps.messageRepo.deleteFromSync(id, deletedAt, position, tx);
      } else if (outcome === "refused") {
        await deps.messageRepo.restoreLocal(ids, tx);
      }
      logger.info("grp.delete.settled", { count: ids.length, outcome });
    },
  };
}

export function grpReactPlanner(deps: GrpPlannerDeps): GroupRowPlanner {
  return {
    recipients: recipientsFn(deps),
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const setAt = await positionOfRow(row, p, "set_at", conversationId, tx, deps);
      const eventId = str(row.op, p, "event_id");
      return planGroup(deps, row, tx, {
        type: "group.reaction.set",
        eventId,
        conversationId,
        plaintext: encodeGroupReactionSet({
          eventId,
          conversationId,
          messageId: str(row.op, p, "message_id"),
          emoji: (p.emoji as string | null) ?? null,
          setAt,
        }),
      });
    },
    async onPeerJobsSettled(row, outcome, tx) {
      const p = await freshDmPayloadOf(row, tx);
      const conversationId = str(row.op, p, "conversation_id");
      const messageId = str(row.op, p, "message_id");
      if (outcome !== "sent") {
        logger.warn("grp.react.not_delivered", { messageId, outcome });
        return;
      }
      const setAt = p.set_at;
      if (typeof setAt !== "number")
        throw new DmRowUnreadableError(row.op, "settled without its set_at");
      const userId = str(row.op, p, "user_id");
      if (p.emoji === null) {
        await deps.reactionRepo.deleteFromSync(messageId, userId, setAt, conversationId, tx);
      } else {
        await deps.reactionRepo.upsertFromSync(
          {
            reaction_id: str(row.op, p, "reaction_id"),
            message_id: messageId,
            user_id: userId,
            emoji: str(row.op, p, "emoji"),
            created_at: str(row.op, p, "created_at"),
            client_status: "SYNCED",
            server_seq: setAt,
          },
          conversationId,
          tx,
        );
      }
    },
  };
}

export function grpPinPlanner(deps: GrpPlannerDeps): GroupRowPlanner {
  return {
    recipients: recipientsFn(deps),
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const setAt = await positionOfRow(row, p, "set_at", conversationId, tx, deps);
      const eventId = str(row.op, p, "event_id");
      if (typeof p.pinned !== "boolean") throw new Error("grp.pin: pinned is not a boolean");
      return planGroup(deps, row, tx, {
        type: "group.pin.set",
        eventId,
        conversationId,
        plaintext: encodeGroupPinSet({
          eventId,
          conversationId,
          messageId: str(row.op, p, "message_id"),
          pinned: p.pinned,
          setAt,
        }),
        // A pin tells PIN, an unpin nothing (`main` pushed for the first only).
        groupTell: { pinned: p.pinned },
      });
    },
    async onPeerJobsSettled(row, outcome, tx) {
      const p = await freshDmPayloadOf(row, tx);
      const messageId = str(row.op, p, "message_id");
      if (outcome !== "sent") {
        logger.warn("grp.pin.not_delivered", { messageId, outcome });
        return;
      }
      if (p.pinned !== true) return;
      const setAt = p.set_at;
      if (typeof setAt !== "number")
        throw new DmRowUnreadableError(row.op, "settled without its set_at");
      await deps.pinRepo.upsertFromSync(
        {
          pin_id: str(row.op, p, "pin_id"),
          conversation_id: str(row.op, p, "conversation_id"),
          message_id: messageId,
          pinned_by: str(row.op, p, "pinned_by"),
          pinned_at: str(row.op, p, "pinned_at"),
          server_seq: setAt,
        },
        tx,
      );
    },
  };
}

// ── grp.receipt ─────────────────────────────────────────────────────────────

/**
 * A read position goes to the AUTHORS of what it newly read and to this
 * account's other devices, and to a peer only while this account is not
 * hidden in the group by Ghost Trail (`receiptsReachPeers`), decided now so a
 * receipt queued before Ghost Trail was turned on is not sent after it. Never to a member that wrote
 * nothing in the span: nobody draws ticks on a message they did not write.
 */
export function grpReceiptPlanner(deps: GrpPlannerDeps): GroupRowPlanner {
  return {
    recipients: recipientsFn(deps),
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const readThrough = p.read_through;
      if (typeof readThrough !== "number") {
        throw new DmRowUnreadableError(row.op, "read_through is not a position");
      }
      const authors = p.authors;
      if (!Array.isArray(authors) || !authors.every(a => typeof a === "string")) {
        throw new DmRowUnreadableError(row.op, "authors is not a list of accounts");
      }
      const toPeers = await receiptsReachPeers(tx, selfOf(row), conversationId);
      const eventId = str(row.op, p, "event_id");
      return planGroup(deps, row, tx, {
        type: "group.receipt",
        eventId,
        conversationId,
        plaintext: encodeGroupReceipt({ eventId, conversationId, readThrough }),
        // MUTATION: every member told — N receipts (N² across the group) where the authors need one.
        only: new Set(toPeers ? (authors as string[]) : []),
      });
    },
    // Nothing to settle: the cursor moved on this device at the tap.
    async onPeerJobsSettled() {},
  };
}

/** The six planners, for the composition root to register (`registerDeliveryOp`). */
export function grpContentPlanners(
  deps: GrpPlannerDeps,
): ReadonlyArray<readonly [GrpContentOp, GroupRowPlanner]> {
  return [
    [GRP_SEND_OP, grpSendPlanner(deps)],
    [GRP_EDIT_OP, grpEditPlanner(deps)],
    [GRP_DELETE_OP, grpDeletePlanner(deps)],
    [GRP_REACT_OP, grpReactPlanner(deps)],
    [GRP_PIN_OP, grpPinPlanner(deps)],
    [GRP_RECEIPT_OP, grpReceiptPlanner(deps)],
  ];
}
