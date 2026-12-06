/**
 * A direct message on the delivery plane: `dm.send`.
 *
 * THE TAP IS UNCHANGED, THE ROAD IS NOT. `sendTextMessage` still commits, in
 * one local transaction, the row (its text sealed under this device's own key),
 * its receipt, its attachments and ONE outbox row — now `dm.send`, which no
 * RPC ever carries: the flusher hands every `dm.*` row to the deposit
 * scheduler, which asks this module's planner what to deposit, to whom.
 *
 * THE PLAN (once per row, inside the scheduler's transaction):
 *   - the message's POSITION on the author's clock (`dmClock.ts`), written to
 *     the row (`created_seq`, and `server_seq` as its version) and claimed in
 *     the held ranges — a DM's order is its author's, sealed in the event;
 *   - the event: the bound body (`encodeDmMessage`) opened from the row's own
 *     copy, with the row fields a server row used to carry (content type,
 *     reply, descriptors) inside the seal (`MessageBody.meta`);
 *   - who: the peer's devices, and this account's other devices (own copies).
 * The position is kept in the row's payload once drawn: a plan that runs again
 * (the transaction rolled back after it, the app died) draws no second one.
 *
 * THE OUTCOME: the message is SENT once every peer deposit settled with
 * one landed (own copies do not gate it), FAILED when every peer deposit was
 * refused, PARKED when a deposit ran out of attempts.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import type { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { encodeDmMessage } from "@/data/crypto/v2/dmEvent";
import { isAuthorPosition, type MessageBody } from "@/data/crypto/v2/messageBody";
import { DmRowUnsettleableError, type DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { nextPosition } from "@/infrastructure/delivery/dmClock";
import { logger } from "@/infrastructure/logger";
import { depositsRefusedReason } from "@/shared/sendFailure";

/** The outbox op of a direct message: deposits, never an RPC. */
export const DM_SEND_OP = "dm.send";

/**
 * Why a `dm.*` row's own deposits were refused for good, as the message, the
 * edit or the act says it: every peer deposit was refused by name (the jobs
 * keep each name, `deposit_jobs.refusal`).
 */
export const DM_DEPOSITS_REFUSED = "rejected:DEPOSITS_REFUSED";

/** A `dm.*` row whose payload this build cannot read: a fault on this device, final. */
export class DmRowUnreadableError extends DmRowUnsettleableError {
  constructor(op: string, why: string) {
    super(op, why);
    this.name = "DmRowUnreadableError";
  }
}

/**
 * A `dm.*` row with nothing left to deposit: the message it is about is gone
 * from this device (an erase) or was deleted before it was sent. The scheduler
 * settles such a row without a deposit; the planner says so by name rather than
 * planning a message nobody will see.
 */
export class DmRowMootError extends Error {
  constructor(
    readonly messageId: string,
    readonly reason: "message-gone" | "message-deleted",
  ) {
    super(`dm row moot: ${messageId} ${reason}`);
    this.name = "DmRowMootError";
  }
}

/** What every DM planner needs; each takes the slice it uses. */
export interface DmPlannerDeps {
  messageRepo: Pick<
    MessageRepository,
    | "placeAuthorPosition"
    | "markDmSent"
    | "markFailed"
    | "markParked"
    | "markEditSynced"
    | "markEditParked"
    | "refuseEdit"
    | "deleteFromSync"
    | "restoreLocal"
  >;
  reactionRepo: Pick<MessageReactionRepository, "upsertFromSync" | "deleteFromSync">;
  pinRepo: Pick<MessagePinRepository, "upsertFromSync">;
  outbox: Pick<OutboxRepository, "updatePayload">;
  directCrypto: Pick<DirectMessageCrypto, "openOwn">;
  /** This device's clock, ms. */
  now: () => number;
}

/** A `dm.*` row's payload, read as an object. */
export function dmPayloadOf(row: OutboxRow): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(row.payload);
  } catch {
    throw new DmRowUnreadableError(row.op, "payload is not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DmRowUnreadableError(row.op, "payload is not an object");
  }
  return raw as Record<string, unknown>;
}

/**
 * The row's payload as it stands in the outbox NOW, in the caller's
 * transaction: the plan may have kept a position in it since the row the
 * caller holds was read.
 */
export async function freshDmPayloadOf(row: OutboxRow, tx: Tx): Promise<Record<string, unknown>> {
  const fresh = await tx.get<OutboxRow>(`SELECT * FROM outbox WHERE outbox_id = ?`, [
    row.outbox_id,
  ]);
  if (!fresh) throw new DmRowUnreadableError(row.op, "the row being settled is gone");
  return dmPayloadOf(fresh);
}

export function str(op: string, p: Record<string, unknown>, key: string): string {
  const v = p[key];
  if (typeof v !== "string" || v === "") throw new DmRowUnreadableError(op, `no ${key}`);
  return v;
}

/**
 * The position a row's act stands at: the one already drawn for it (kept in
 * its payload under `key`), or a new one from the conversation's clock, kept
 * there in the same transaction. A plan run twice places the act once.
 */
export async function positionOfRow(
  row: OutboxRow,
  payload: Record<string, unknown>,
  key: string,
  conversationId: string,
  tx: Tx,
  deps: Pick<DmPlannerDeps, "outbox" | "now">,
): Promise<number> {
  const held = payload[key];
  if (held !== undefined) {
    if (!isAuthorPosition(held)) throw new DmRowUnreadableError(row.op, `${key} is not a position`);
    return held;
  }
  const position = await nextPosition(tx, conversationId, deps.now());
  if ((await deps.outbox.updatePayload(row.outbox_id, { ...payload, [key]: position }, tx)) === 0) {
    throw new DmRowUnreadableError(row.op, "the row being planned is gone");
  }
  return position;
}

/** The fields of a queued DM send. */
export interface DmSendPayload {
  message_id: string;
  conversation_id: string;
  /** The other party of the conversation: whose devices it is deposited to. */
  peer_user_id: string;
  /** This account. */
  sender_id: string;
  version_id: string;
  sent_at: string;
  /** The body sealed under this device's own key — the row's `encrypted_content`. */
  self_sealed: string;
}

/** The payload of a `dm.send` row: what its planner reads, nothing it could read elsewhere. */
export function dmSendPayload(p: DmSendPayload): Record<string, unknown> {
  return { ...p };
}

/**
 * The planner of `dm.send`. Registered by the composition root under
 * `DM_SEND_OP` (`registerDmOp`).
 */
export function dmSendPlanner(deps: DmPlannerDeps): DmRowPlanner {
  return {
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const messageId = str(row.op, p, "message_id");
      const conversationId = str(row.op, p, "conversation_id");
      const peer = str(row.op, p, "peer_user_id");
      const senderId = str(row.op, p, "sender_id");
      const versionId = str(row.op, p, "version_id");
      const sentAt = str(row.op, p, "sent_at");
      const selfSealed = str(row.op, p, "self_sealed");

      const msg = await tx.get<{
        deleted_at: string | null;
        content_type: string;
        reply_to_message_id: string | null;
        metadata: string | null;
        version_id: string | null;
      }>(
        `SELECT deleted_at, content_type, reply_to_message_id, metadata, version_id
           FROM messages WHERE message_id = ? AND conversation_id = ?`,
        [messageId, conversationId],
      );
      if (!msg) throw new DmRowMootError(messageId, "message-gone");
      if (msg.deleted_at !== null) throw new DmRowMootError(messageId, "message-deleted");

      const position = await positionOfRow(row, p, "position", conversationId, tx, deps);
      await deps.messageRepo.placeAuthorPosition(messageId, position, tx);

      const own = await deps.directCrypto.openOwn(selfSealed);
      const body: MessageBody = {
        text: own.text,
        ...(own.linkPreview ? { linkPreview: own.linkPreview } : {}),
        ...(own.attachmentKeys ? { attachmentKeys: own.attachmentKeys } : {}),
        position,
        // Read from the row NOW, not at the tap: the upload of the message's
        // files writes their content ids into the row's descriptors before this
        // row is planned (it is the upload's child).
        meta: {
          contentType: msg.content_type,
          replyToMessageId: msg.reply_to_message_id,
          metadata: msg.metadata,
        },
      };
      const bytes = encodeDmMessage(
        {
          suite: CURRENT_SUITE.id,
          senderUserId: senderId,
          conversationId,
          messageId,
          versionId,
          purpose: "message",
          sentAtMs: Date.parse(sentAt),
          // Each recipient device gets a deposit of its own, sealed to it alone;
          // the bound list of devices was the shared fan-out's, and a
          // DM has none.
          addressed: [],
          rosterVersions: [],
        },
        body,
      );
      return {
        event: {
          type: "message.new",
          // The receiver's key for content: the message and its version.
          eventId: `${messageId}:${versionId}`,
          conversationId,
          body: bytes,
        },
        peers: [peer],
        ownCopy: true,
        position,
      };
    },

    async onPeerJobsSettled(row, outcome, tx, refusal) {
      const p = await freshDmPayloadOf(row, tx);
      const messageId = str(row.op, p, "message_id");
      if (outcome === "sent") await deps.messageRepo.markDmSent(messageId, tx);
      else if (outcome === "refused") {
        const reason = depositsRefusedReason(refusal, DM_DEPOSITS_REFUSED);
        await deps.messageRepo.markFailed(messageId, reason, tx);
      } else await deps.messageRepo.markParked(messageId, tx);
      logger.info("dm.send.settled", { messageId, outcome });
    },
  };
}

/**
 * A `dm.send` the scheduler has not planned yet: waiting or parked, never in
 * flight, and with no position drawn (the plan keeps one in the payload, and a
 * planned row may have deposits on their way). What a delete may take back
 * whole — the peer never heard of the message.
 */
export function isUnplannedDmJob(job: OutboxRow): boolean {
  if (job.status !== "PENDING" && job.status !== "FAILED") return false;
  return dmPayloadOf(job).position === undefined;
}

/**
 * The other party of a direct conversation as this device holds it, or null
 * when the conversation is not a DM here. Read before the caller's transaction
 * (a read on the read connection inside one would not see its own writes).
 */
export async function dmPeerOf(
  db: Pick<Tx, "get">,
  conversationId: string,
  selfUserId: string,
): Promise<string | null> {
  const row = await db.get<{ conversation_type: string; peer: string | null }>(
    `SELECT c.conversation_type,
            (SELECT cp.user_id FROM conversation_participants cp
              WHERE cp.conversation_id = c.conversation_id AND cp.user_id != ?
              LIMIT 1) AS peer
       FROM conversations c WHERE c.conversation_id = ?`,
    [selfUserId, conversationId],
  );
  if (!row || row.conversation_type !== "DIRECT") return null;
  if (!row.peer) {
    throw new Error(`direct conversation ${conversationId} names no other party on this device`);
  }
  return row.peer;
}
