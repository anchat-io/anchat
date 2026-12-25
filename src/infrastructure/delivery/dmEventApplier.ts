/**
 * The content plane's appliers: what a DM deposit
 * that opened writes on this device — a message, an edit, a delete, a
 * reaction, a pin, a read position.
 *
 * Each runs INSIDE the deposit's own transaction, after the open stepped the
 * session and the certificate proved the sender, before that transaction
 * commits (the pipeline's). So an applier NEVER throws to refuse an event:
 * a throw rolls the transaction back, and with it the session step the open
 * made — the event would come again and open under a session that has moved
 * on ("land what you opened"). A refused event is DROPPED:
 * logged by name, nothing written, and the transaction commits the session
 * step alone. A throw is reserved for a fault (the database, the Keychain),
 * which the deposit retries whole.
 *
 * The refusals, each a fact of its own:
 *   - `DM_EVENT_MALFORMED`: an event routed as one type that is another, or a
 *     DM message without the row fields it carries (a body that does not
 *     decode at all is refused before any applier, by `decodeDmEvent`);
 *   - the conversation erased from this device (checked after the open, by
 *     necessity: the conversation id is inside the seal);
 *   - `DM_UNKNOWN_CONVERSATION`: an event about a conversation this device
 *     does not hold, from a sender it could not be laid for (a stranger, a closed relation, a
 *     chat a contact record says ended); from this account or an open relation it is kept
 *     until the conversation is laid instead (`dm-pending`);
 *   - `DM_EVENT_NOT_PERMITTED`: a sender the rule of the event does not allow;
 *   - `POSITION_AHEAD`: a position past what the deposit could have been sealed at.
 */

import type { Tx } from "@/infrastructure/db";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import {
  isDmEventPermitted,
  type DmContentEventType,
  type DmEventRead,
} from "@/data/crypto/v2/dmEvent";
import { conversationClosedIn, type DepositStanding } from "@/data/repositories/depositStanding";
import { writeSyncedMessage } from "@/infrastructure/sync/backfillSnapshot";
import { isPositionAhead, observePosition, positionMs } from "./dmClock";
import { applyReadThrough } from "./readThrough";
import type { DepositApplier, DepositParked, OpenedDmEvent } from "./interfaces";
import { readContact } from "./doorKeeper";
import { dmKeptAhead } from "@/data/repositories/DepositWaitingRepository";

type Infra = ReturnType<typeof getLocalFirstInfra>;

export interface DmApplierDeps {
  /** The infra of the account the mailbox belongs to. */
  infra: () => Infra;
  /** This account. */
  selfUserId: () => string;
}

/** Why an event was dropped, as the log names it. */
type DropReason =
  | "DM_EVENT_MALFORMED"
  | "DM_EVENT_NOT_PERMITTED"
  | "DM_UNKNOWN_CONVERSATION"
  | "POSITION_AHEAD"
  | "conversation-erased"
  | "message-not-held";

function drop(e: OpenedDmEvent, reason: DropReason, detail?: Record<string, unknown>): void {
  logger.warn("dm.event_dropped", {
    type: e.type,
    reason,
    senderUserId: e.sender.userId,
    mailboxSeq: e.mailboxSeq,
    ...detail,
  });
}

/** The direct conversation an event names, as this device holds it: its other party. */
async function heldDm(
  tx: Tx,
  conversationId: string,
  selfUserId: string,
): Promise<{ peer: string } | null> {
  const row = await tx.get<{ conversation_type: string; peer: string | null }>(
    `SELECT c.conversation_type,
            (SELECT cp.user_id FROM conversation_participants cp
              WHERE cp.conversation_id = c.conversation_id AND cp.user_id != ?
              LIMIT 1) AS peer
       FROM conversations c WHERE c.conversation_id = ?`,
    [selfUserId, conversationId],
  );
  if (!row || row.conversation_type !== "DIRECT" || !row.peer) return null;
  return { peer: row.peer };
}

/** The rows a delete or an edit is about, and who wrote each, as this device holds them. */
async function authorsOf(
  tx: Tx,
  conversationId: string,
  messageIds: readonly string[],
): Promise<Map<string, string>> {
  const authors = new Map<string, string>();
  for (const id of messageIds) {
    const row = await tx.get<{ sender_id: string }>(
      `SELECT sender_id FROM messages WHERE message_id = ? AND conversation_id = ?`,
      [id, conversationId],
    );
    if (row) authors.set(id, row.sender_id);
  }
  return authors;
}

/**
 * The checks every content event passes before it writes: readable, of the
 * type the pipeline routed, about a conversation held and not erased, from a
 * sender its rule allows, at a position the deposit could carry. Null = dropped
 * (logged here); a park answer = kept until its conversation is laid (`dm-pending`).
 */
async function admit(
  e: OpenedDmEvent,
  tx: Tx,
  deps: DmApplierDeps,
  /** The facts the deposit's transaction already read: its conversation's closure among them. */
  standing?: DepositStanding,
): Promise<{ read: DmEventRead; conversationId: string; peer: string } | DepositParked | null> {
  // Decoded once by the pipeline (`decodeDmEvent`): a malformed body was
  // refused there and never routed here.
  const read: DmEventRead = e.body;
  if (read.type !== e.type) {
    drop(e, "DM_EVENT_MALFORMED", { detail: `routed as ${e.type}, reads as ${read.type}` });
    return null;
  }
  const conversationId =
    "bound" in read
      ? read.bound.fields.conversationId
      : "event" in read
        ? read.event.conversationId
        : null;
  if (!conversationId) {
    drop(e, "DM_EVENT_MALFORMED", { detail: "names no conversation" });
    return null;
  }
  if (await conversationClosedIn(tx, conversationId, standing)) {
    drop(e, "conversation-erased", { conversationId });
    return null;
  }
  const self = deps.selfUserId();
  const held = await heldDm(tx, conversationId, self);
  if (!held) {
    // The conversation may still be laid here by another road (a sibling's accept, the contact
    // record, a request judged after its tier): its session already stepped, so this opened
    // event is the only copy there is. It is kept for that laying when it comes from this
    // account or from an account this device holds a relation with that is not closed; from
    // anyone else it is dropped by name, as before.
    // MUTATION: dropped — the first messages of a chat accepted on a sibling are lost here.
    // MUTATION: kept for anyone — any readable stranger fills the device for 30 days.
    if (await mayBeLaidHere(tx, e.sender.userId, self, conversationId)) {
      return { park: "dm-pending", dmConversation: conversationId };
    }
    drop(e, "DM_UNKNOWN_CONVERSATION", { conversationId });
    return null;
  }
  const position = positionOf(read);
  if (position !== null && isPositionAhead(position, e.depositedMin)) {
    drop(e, "POSITION_AHEAD", { conversationId, position, depositedMin: e.depositedMin });
    return null;
  }
  return { read, conversationId, peer: held.peer };
}

/**
 * Whether a direct conversation with `sender` can still be laid on this device: no contact
 * record says this conversation ended (closed on it, or ended for a peer who stays a group
 * co-member), and the sender is this account (a sibling's own copy) or this device holds a
 * contact record of theirs that is not closed. Read in the deposit's transaction, only on the
 * road where the conversation is not held.
 */
async function mayBeLaidHere(
  tx: Tx,
  sender: string,
  self: string,
  conversationId: string,
): Promise<boolean> {
  // MUTATION: not read — an own copy of a chat closed on a sibling and never laid here is kept
  //   for 30 days and never released.
  if (await conversationEndedByRecord(tx, conversationId)) return false;
  if (sender === self) return true;
  const contact = await readContact(tx, sender);
  return contact !== null && contact.state !== "closed";
}

/** Whether the newest contact record of any peer says this direct conversation ended. */
async function conversationEndedByRecord(tx: Tx, conversationId: string): Promise<boolean> {
  const row = await tx.get<{ one: number }>(
    `SELECT 1 AS one FROM account_records_local r
      WHERE r.kind = 'contact' AND r.deleted = 0
        AND r.epoch = (SELECT MAX(n.epoch) FROM account_records_local n
                        WHERE n.kind = 'contact' AND n.key = r.key)
        AND ((json_extract(r.body, '$.state') = 'closed'
              AND json_extract(r.body, '$.conversation_id') = ?)
             OR json_extract(r.body, '$.ended_conv') = ?)
      LIMIT 1`,
    [conversationId, conversationId],
  );
  return row !== null;
}

/** The position an event carries, for the bound and the clock. */
function positionOf(read: DmEventRead): number | null {
  switch (read.type) {
    case "message.new":
    case "message.edited":
      return read.bound.body.position ?? null;
    case "message.deleted":
      return read.event.position;
    case "reaction.set":
    case "pin.set":
      return read.event.setAt;
    case "receipt":
      return read.event.readThrough;
    default:
      return null;
  }
}

function permitted(
  e: OpenedDmEvent,
  type: DmContentEventType,
  peer: string,
  self: string,
  authors: readonly string[],
): boolean {
  const ok = isDmEventPermitted(type, {
    senderUserId: e.sender.userId,
    selfUserId: self,
    peerUserId: peer,
    senderIsContact: false,
    requestOutToSender: false,
    authors,
  });
  if (!ok) drop(e, "DM_EVENT_NOT_PERMITTED", { peer });
  return ok;
}

/** A row id of the act that set a reaction or a pin: the event's id, in the shape the rows keep. */
function rowIdOf(eventId: string): string {
  return `${eventId.slice(0, 8)}-${eventId.slice(8, 12)}-${eventId.slice(12, 16)}-${eventId.slice(16, 20)}-${eventId.slice(20)}`;
}

const isoOf = (ms: number): string => new Date(ms).toISOString();

function messageApplier(
  deps: DmApplierDeps,
  type: "message.new" | "message.edited",
): DepositApplier {
  return {
    async apply(e, tx, standing) {
      const admitted = await admit(e, tx, deps, standing);
      if (admitted && "park" in admitted) return admitted;
      if (
        !admitted ||
        (admitted.read.type !== "message.new" && admitted.read.type !== "message.edited")
      )
        return;
      const { bound } = admitted.read;
      const { fields, body } = bound;
      const self = deps.selfUserId();
      // The body binds its sender; the certificate proved one. They are the
      // same account, or the body was moved under another's deposit.
      if (fields.senderUserId !== e.sender.userId) {
        drop(e, "DM_EVENT_NOT_PERMITTED", { detail: "the body names another sender" });
        return;
      }
      if (!body.meta || body.position === undefined) {
        drop(e, "DM_EVENT_MALFORMED", { detail: "a DM message without its row fields" });
        return;
      }
      let position = body.position;
      let editedAt: string | null = null;
      let sentAt = isoOf(fields.sentAtMs);
      if (type === "message.edited") {
        const held = await tx.get<{
          sender_id: string;
          created_seq: number | null;
          sent_at: string;
        }>(
          `SELECT sender_id, created_seq, sent_at FROM messages
            WHERE message_id = ? AND conversation_id = ?`,
          [fields.messageId, admitted.conversationId],
        );
        if (!held || held.created_seq === null) {
          // Its message may be kept still, ahead of it, for a chat laid only now: it runs behind.
          // MUTATION: dropped — an edit that overtook its kept message is lost.
          if (await dmKeptAhead(tx, admitted.conversationId, e.mailboxSeq)) {
            return { park: "dm-pending", dmConversation: admitted.conversationId, dueNow: true };
          }
          drop(e, "message-not-held", { messageId: fields.messageId });
          return;
        }
        if (!permitted(e, type, admitted.peer, self, [held.sender_id])) return;
        position = held.created_seq;
        editedAt = isoOf(fields.sentAtMs);
        sentAt = held.sent_at;
      } else if (!permitted(e, type, admitted.peer, self, [])) {
        return;
      }
      const infra = deps.infra();
      await writeSyncedMessage(
        infra,
        {
          seqDomain: "author",
          message_id: fields.messageId,
          conversation_id: admitted.conversationId,
          sender_id: e.sender.userId,
          content_type: body.meta.contentType,
          reply_to_message_id: body.meta.replyToMessageId,
          metadata: body.meta.metadata,
          sent_at: sentAt,
          edited_at: editedAt,
          version_id: fields.versionId,
          position,
          version_position: body.position,
          text: body.text,
          ...(body.linkPreview ? { linkPreview: body.linkPreview } : {}),
          ...(body.attachmentKeys ? { attachmentKeys: body.attachmentKeys } : {}),
        },
        tx,
        standing,
      );
      await observePosition(tx, admitted.conversationId, body.position);
    },
  };
}

function deletedApplier(deps: DmApplierDeps): DepositApplier {
  return {
    async apply(e, tx, standing) {
      const admitted = await admit(e, tx, deps, standing);
      if (admitted && "park" in admitted) return admitted;
      if (!admitted || admitted.read.type !== "message.deleted") return;
      const { event } = admitted.read;
      const authors = await authorsOf(tx, admitted.conversationId, event.messageIds);
      // A delete of messages this device never held deletes nothing here; the
      // ones it holds must all be the sender's own.
      // Some of its messages may be kept still, ahead of it, for a chat laid only now: the whole
      // delete runs behind them, so none of them comes back once applied.
      // MUTATION: only when none is held — a delete of a held and a kept message resurrects the kept.
      if (
        authors.size < event.messageIds.length &&
        (await dmKeptAhead(tx, admitted.conversationId, e.mailboxSeq))
      ) {
        return { park: "dm-pending", dmConversation: admitted.conversationId, dueNow: true };
      }
      if (authors.size === 0) {
        drop(e, "message-not-held", { count: event.messageIds.length });
        return;
      }
      if (
        !permitted(e, "message.deleted", admitted.peer, deps.selfUserId(), [...authors.values()])
      ) {
        return;
      }
      const repo = deps.infra().messageRepo;
      for (const id of authors.keys()) {
        await repo.deleteFromSync(id, event.deletedAt, event.position, tx);
      }
      await observePosition(tx, admitted.conversationId, event.position);
    },
  };
}

function reactionApplier(deps: DmApplierDeps): DepositApplier {
  return {
    async apply(e, tx, standing) {
      const admitted = await admit(e, tx, deps, standing);
      if (admitted && "park" in admitted) return admitted;
      if (!admitted || admitted.read.type !== "reaction.set") return;
      const { event } = admitted.read;
      if (!permitted(e, "reaction.set", admitted.peer, deps.selfUserId(), [])) return;
      const repo = deps.infra().reactionRepo;
      // The last writer by the author's clock wins, through the repository's
      // own ordering on the version (`server_seq`) and its tombstone.
      if (event.emoji === null) {
        await repo.deleteFromSync(
          event.messageId,
          e.sender.userId,
          event.setAt,
          admitted.conversationId,
          tx,
        );
      } else {
        await repo.upsertFromSync(
          {
            reaction_id: rowIdOf(event.eventId),
            message_id: event.messageId,
            user_id: e.sender.userId,
            emoji: event.emoji,
            created_at: isoOf(positionMs(event.setAt)),
            client_status: "SYNCED",
            server_seq: event.setAt,
          },
          admitted.conversationId,
          tx,
        );
      }
      await observePosition(tx, admitted.conversationId, event.setAt);
    },
  };
}

function pinApplier(deps: DmApplierDeps): DepositApplier {
  return {
    async apply(e, tx, standing) {
      const admitted = await admit(e, tx, deps, standing);
      if (admitted && "park" in admitted) return admitted;
      if (!admitted || admitted.read.type !== "pin.set") return;
      const { event } = admitted.read;
      if (!permitted(e, "pin.set", admitted.peer, deps.selfUserId(), [])) return;
      // The newer act by the author's clock wins. The pin table keeps one row
      // per pinned message and none for an unpinned one, so an unpin is judged
      // against the pin it would remove, and a pin against the one it replaces.
      const current = await tx.get<{ server_seq: number | null }>(
        `SELECT server_seq FROM message_pins WHERE conversation_id = ? AND message_id = ?`,
        [admitted.conversationId, event.messageId],
      );
      const newer = current?.server_seq != null && current.server_seq >= event.setAt;
      const repo = deps.infra().messagePinRepo;
      if (!newer) {
        if (event.pinned) {
          await repo.upsertFromSync(
            {
              pin_id: rowIdOf(event.eventId),
              conversation_id: admitted.conversationId,
              message_id: event.messageId,
              pinned_by: e.sender.userId,
              pinned_at: isoOf(positionMs(event.setAt)),
              server_seq: event.setAt,
            },
            tx,
          );
        } else {
          await repo.deleteFromSync(admitted.conversationId, event.messageId, tx);
        }
      }
      await observePosition(tx, admitted.conversationId, event.setAt);
    },
  };
}

function receiptApplier(deps: DmApplierDeps): DepositApplier {
  return {
    async apply(e, tx, standing) {
      // `admit` and `permitted` say their own drops (`dm.event_dropped`); every other way out of
      // here is said as `receipt.not_applied` by its reason (an own sibling's
      // receipt that moved nothing left no line, and a held read could not be told from it).
      // MUTATION: a silent return — a receipt that applied to no message reads as never opened.
      const admitted = await admit(e, tx, deps, standing);
      if (admitted && "park" in admitted) return admitted;
      if (!admitted) return;
      if (admitted.read.type !== "receipt") {
        notApplied(e, "not-a-receipt");
        return;
      }
      const { event } = admitted.read;
      if (!permitted(e, "receipt", admitted.peer, deps.selfUserId(), [])) return;
      await applyReadThrough(
        tx,
        deps.infra().participantRepo,
        admitted.conversationId,
        e.sender.userId,
        event.readThrough,
        deps.selfUserId(),
        { plane: "dm", mailboxSeq: e.mailboxSeq },
      );
    },
  };
}

/**
 * A receipt that opened and passed its checks and moved no cursor, by its reason, with the fields
 * `dm.event_dropped` carries (no conversation, no position).
 */
function notApplied(e: OpenedDmEvent, reason: "not-a-receipt"): void {
  logger.info("receipt.not_applied", {
    reason,
    mailboxSeq: e.mailboxSeq,
    senderUserId: e.sender.userId,
  });
}

/**
 * The content plane's appliers, by event type, for the composition root to
 * register (`registerDmEvent`).
 */
export function dmContentAppliers(
  deps: DmApplierDeps,
): ReadonlyArray<readonly [DmContentEventType, DepositApplier]> {
  return [
    ["message.new", messageApplier(deps, "message.new")],
    ["message.edited", messageApplier(deps, "message.edited")],
    ["message.deleted", deletedApplier(deps)],
    ["reaction.set", reactionApplier(deps)],
    ["pin.set", pinApplier(deps)],
    ["receipt", receiptApplier(deps)],
  ];
}
