/**
 * The appliers of a private group's content events:
 * what a 0x20 deposit that opened writes on this device.
 *
 * Same discipline as the DM appliers (`dmEventApplier.ts`): each runs INSIDE the
 * deposit's own transaction, after the chain step committed and the certificate
 * proved the sender, so an applier NEVER throws to refuse an event — a throw
 * rolls the chain step back and the event would come again under a key that has
 * moved on. A refused event is DROPPED, logged by name, and the transaction
 * commits the step alone.
 *
 * What the transport already judged (the pipeline's `applyGroup`, the opener's
 * membership rules): the kind it came in, a position within its bound, an erased
 * conversation, a replay, a sender that is a member of the head (or was removed
 * inside the in-flight window). What is judged HERE is each event's own
 * authority, against the HEAD's roles (`AdminStands`, `message-delete:120` and
 * `message-pin:181` moved):
 *   - an edit: the author only;
 *   - a delete: the author, or an OWNER/ADMIN of the head;
 *   - a pin: an OWNER/ADMIN of the head;
 *   - a message, a reaction, a receipt: any member.
 *
 * THE AUTHOR'S CARD KEY RIDES ITS MESSAGE (`MessageBody.profileKey`): a message or
 * an edit that is stored hands it over in the same transaction, as the key of the
 * account the certificate proved and of no other (`onMessageCardKey`). A message
 * that is dropped or parked hands over nothing.
 *
 * THE ROW IS WRITTEN BY THE ONE WRITER (`writeSyncedMessage`, author order): the
 * ranges claim `[0, p]` there, because the mailbox is a private group's only
 * source and holds everything this device will ever receive of it.
 */

import type { Tx } from "@/infrastructure/db";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { GROUP_CONTENT_SENDERS, type GroupContentEventType } from "@/data/crypto/v2/groupEvent";
import { belowPrivateJoinFloor } from "@/data/repositories/groupJoinFloor";
import { writeSyncedMessage } from "@/infrastructure/sync/backfillSnapshot";
import { observePosition, positionMs } from "./dmClock";
import { applyReadThrough } from "./readThrough";
import { withoutOwnMentionWhileHidden } from "@/core/use-cases/settings/ghostTrail";
import type {
  GroupContentApplier,
  GroupMembershipSource,
  GroupParked,
  OpenedGroupEvent,
} from "./interfaces";

type Infra = ReturnType<typeof getLocalFirstInfra>;

export interface GroupApplierDeps {
  /** The infra of the account the mailbox belongs to. */
  infra: () => Infra;
  membership: GroupMembershipSource;
  /** The account the mailbox belongs to: whose join floor a message is judged against. */
  selfUserId: string;
  /**
   * The card key a stored message carried, as its authenticated sender's
   * (`ProfileDistribution.receiveMessageCardKey`), in the deposit's transaction;
   * what follows the commit is the port's own to run. It never throws: a key that
   * could not be stored costs no message.
   */
  onMessageCardKey: (
    senderUserId: string,
    key: { epoch: number; key: Uint8Array },
    tx: Tx,
  ) => Promise<void>;
}

/**
 * A group message row landed (a `group.message.new` written): an edit that overtook it and waits
 * under `group-message-pending` is due now. A command topic, emitted after commit with
 * `{ conversationId, messageId }`.
 */
export const GROUP_MESSAGE_LANDED = "group_message_landed";

type DropReason =
  | "GROUP_EVENT_NOT_PERMITTED"
  | "GROUP_EVENT_MALFORMED"
  | "GROUP_UNKNOWN"
  | "GROUP_BELOW_FLOOR"
  | "message-not-held";

function drop(e: OpenedGroupEvent, reason: DropReason, detail?: Record<string, unknown>): void {
  logger.warn("group.event_dropped", {
    type: e.type,
    reason,
    senderUserId: e.sender.userId,
    mailboxSeq: e.mailboxSeq,
    ...detail,
  });
}

const isoOf = (ms: number): string => new Date(ms).toISOString();

/** A row id of the act that set a reaction or a pin: the event's id, in the shape the rows keep. */
function rowIdOf(eventId: string): string {
  return `${eventId.slice(0, 8)}-${eventId.slice(8, 12)}-${eventId.slice(12, 16)}-${eventId.slice(16, 20)}-${eventId.slice(20)}`;
}

/** Whether the sender is an OWNER or ADMIN of the head (null: no head held). */
async function adminAtHead(
  deps: GroupApplierDeps,
  e: OpenedGroupEvent,
  tx: Tx,
): Promise<boolean | null> {
  const head = await deps.membership.head(e.conversationId, tx);
  if (!head) return null;
  return head.members.some(
    m => m.userId === e.sender.userId && m.accepted && (m.role === "OWNER" || m.role === "ADMIN"),
  );
}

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

function messageApplier(
  deps: GroupApplierDeps,
  type: "group.message.new" | "group.message.edited",
): GroupContentApplier {
  return {
    async apply(e, tx): Promise<void | GroupParked> {
      if (e.body.type !== "group.message.new" && e.body.type !== "group.message.edited") {
        drop(e, "GROUP_EVENT_MALFORMED", {
          detail: `routed as ${e.type}, reads as ${e.body.type}`,
        });
        return;
      }
      const { fields, body } = e.body.bound;
      // The body binds its sender; the certificate proved one. The same account,
      // or the body was moved under another's deposit.
      if (fields.senderUserId !== e.sender.userId) {
        drop(e, "GROUP_EVENT_NOT_PERMITTED", { detail: "the body names another sender" });
        return;
      }
      if (!body.meta || body.position === undefined) {
        drop(e, "GROUP_EVENT_MALFORMED", { detail: "a group message without its row fields" });
        return;
      }
      let position = body.position;
      let editedAt: string | null = null;
      let sentAt = isoOf(fields.sentAtMs);
      if (type === "group.message.edited") {
        const held = await tx.get<{
          sender_id: string;
          created_seq: number | null;
          sent_at: string;
        }>(
          `SELECT sender_id, created_seq, sent_at FROM messages
            WHERE message_id = ? AND conversation_id = ?`,
          [fields.messageId, e.conversationId],
        );
        // An edit that overtook its original (another sender's deposit, a re-address, a gap
        // filling) waits for it, never dropped: the chain stepped and the mailbox keeps no copy.
        // The retention bounds the wait; a message never addressed to this account expires by name.
        // MUTATION: dropped as `message-not-held` — an edit that arrives first is lost for good.
        if (!held || held.created_seq === null) {
          logger.info("group.edit_waits_for_message", { messageId: fields.messageId });
          return { park: "group-message-pending" };
        }
        // MUTATION: the author rule dropped — any member rewrites another's message.
        if (held.sender_id !== e.sender.userId) {
          drop(e, "GROUP_EVENT_NOT_PERMITTED", { detail: "an edit of another's message" });
          return;
        }
        position = held.created_seq;
        editedAt = isoOf(fields.sentAtMs);
        sentAt = held.sent_at;
      }
      // THE JOIN FLOOR, READ FROM THE LOG: a message carries the log head it was
      // sealed at, and this account's floor is the rev of the entry that invited it. A message
      // sealed below it is a late deposit of what was said before this account was asked in:
      // dropped by name, the chain step committed alone (the mailbox keeps no second copy);
      // never stored, so no read shows it. An edit stands on a held row and keeps its place.
      // MUTATION: the check dropped — a late deposit from before the invite is stored and shown.
      if (type === "group.message.new") {
        if (!body.logAt) {
          drop(e, "GROUP_EVENT_MALFORMED", { detail: "a group message without its log position" });
          return;
        }
        if (await belowPrivateJoinFloor(tx, e.conversationId, deps.selfUserId, body.logAt.rev)) {
          drop(e, "GROUP_BELOW_FLOOR", { rev: body.logAt.rev });
          return;
        }
      }
      // This account's own mention is taken out while it is hidden in the group:
      // no server sees a private group's mentions, so its own device is the one
      // place that can keep it out of them.
      // MUTATION: the sender's metadata stored as sent — a hidden member is
      //   rung through a muted group, badged and drawn as mentioned.
      const metadata = await withoutOwnMentionWhileHidden(
        tx,
        deps.selfUserId,
        e.conversationId,
        body.meta.metadata,
      );
      await writeSyncedMessage(
        deps.infra(),
        {
          seqDomain: "author",
          message_id: fields.messageId,
          conversation_id: e.conversationId,
          sender_id: e.sender.userId,
          content_type: body.meta.contentType,
          reply_to_message_id: body.meta.replyToMessageId,
          metadata,
          sent_at: sentAt,
          edited_at: editedAt,
          version_id: fields.versionId,
          position,
          version_position: body.position,
          text: body.text,
          encryption_version: GROUP_V2_ENCRYPTION_VERSION,
          // Where the message was first sealed, from the message itself (a re-address keeps the
          // first send's): what this account's later edit of it is judged on. An edit's head
          // is never kept.
          // MUTATION: the edit's `logAt` kept too — a later edit reaches members invited since.
          ...(type === "group.message.new" && body.logAt ? { logRev: body.logAt.rev } : {}),
          ...(body.linkPreview ? { linkPreview: body.linkPreview } : {}),
          ...(body.attachmentKeys ? { attachmentKeys: body.attachmentKeys } : {}),
        },
        tx,
      );
      await observePosition(tx, e.conversationId, body.position);
      // The author's card key, once the message is stored: owned by the account the
      // sender certificate proved (`e.sender`), which the body's own sender field was
      // held equal to above — never by a name read from the body alone.
      // MUTATION: `fields.senderUserId` with the equality above dropped — a member
      //   seals a body naming another account and plants a key for it.
      if (body.profileKey) await deps.onMessageCardKey(e.sender.userId, body.profileKey, tx);
      // MUTATION: not emitted — an edit waiting for this message waits out the retention.
      if (type === "group.message.new") {
        tx.emit(GROUP_MESSAGE_LANDED, {
          conversationId: e.conversationId,
          messageId: fields.messageId,
        });
      }
    },
  };
}

function deletedApplier(deps: GroupApplierDeps): GroupContentApplier {
  return {
    async apply(e, tx) {
      if (e.body.type !== "group.message.deleted") return drop(e, "GROUP_EVENT_MALFORMED");
      const { event } = e.body;
      const authors = await authorsOf(tx, e.conversationId, event.messageIds);
      if (authors.size === 0)
        return drop(e, "message-not-held", { count: event.messageIds.length });
      const own = [...authors.values()].every(a => a === e.sender.userId);
      if (!own) {
        // A delete of another's message is an owner's or an admin's, by the HEAD.
        // MUTATION: the head's roles unread — any member deletes anyone's message.
        const admin = await adminAtHead(deps, e, tx);
        if (!admin)
          return drop(e, "GROUP_EVENT_NOT_PERMITTED", { detail: "not an admin of the head" });
      }
      const repo = deps.infra().messageRepo;
      for (const id of authors.keys()) {
        await repo.deleteFromSync(id, event.deletedAt, event.position, tx);
      }
      await observePosition(tx, e.conversationId, event.position);
    },
  };
}

function reactionApplier(deps: GroupApplierDeps): GroupContentApplier {
  return {
    async apply(e, tx) {
      if (e.body.type !== "group.reaction.set") return drop(e, "GROUP_EVENT_MALFORMED");
      const { event } = e.body;
      const repo = deps.infra().reactionRepo;
      if (event.emoji === null) {
        await repo.deleteFromSync(
          event.messageId,
          e.sender.userId,
          event.setAt,
          e.conversationId,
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
          e.conversationId,
          tx,
        );
      }
      await observePosition(tx, e.conversationId, event.setAt);
    },
  };
}

function pinApplier(deps: GroupApplierDeps): GroupContentApplier {
  return {
    async apply(e, tx) {
      if (e.body.type !== "group.pin.set") return drop(e, "GROUP_EVENT_MALFORMED");
      const { event } = e.body;
      // MUTATION: the head's roles unread — any member pins.
      if (!(await adminAtHead(deps, e, tx))) {
        return drop(e, "GROUP_EVENT_NOT_PERMITTED", { detail: "not an admin of the head" });
      }
      const current = await tx.get<{ server_seq: number | null }>(
        `SELECT server_seq FROM message_pins WHERE conversation_id = ? AND message_id = ?`,
        [e.conversationId, event.messageId],
      );
      const newer = current?.server_seq != null && current.server_seq >= event.setAt;
      const repo = deps.infra().messagePinRepo;
      if (!newer) {
        if (event.pinned) {
          await repo.upsertFromSync(
            {
              pin_id: rowIdOf(event.eventId),
              conversation_id: e.conversationId,
              message_id: event.messageId,
              pinned_by: e.sender.userId,
              pinned_at: isoOf(positionMs(event.setAt)),
              server_seq: event.setAt,
            },
            tx,
          );
        } else {
          await repo.deleteFromSync(e.conversationId, event.messageId, tx);
        }
      }
      await observePosition(tx, e.conversationId, event.setAt);
    },
  };
}

function receiptApplier(deps: GroupApplierDeps): GroupContentApplier {
  return {
    async apply(e, tx) {
      if (e.body.type !== "group.receipt") return drop(e, "GROUP_EVENT_MALFORMED");
      const { event } = e.body;
      // A receipt names no message of anyone else's to the receiver: the position
      // read through is the fact, applied with or without a held message at it.
      await applyReadThrough(
        tx,
        deps.infra().participantRepo,
        e.conversationId,
        e.sender.userId,
        event.readThrough,
        deps.selfUserId,
        { plane: "group", mailboxSeq: e.mailboxSeq },
      );
    },
  };
}

/** The six appliers, by event type, for the composition root (`registerGroupEvent`). */
export function groupContentAppliers(
  deps: GroupApplierDeps,
): ReadonlyArray<readonly [GroupContentEventType, GroupContentApplier]> {
  // The sender rules of the catalogue are the ones enforced above: held equal by a spec.
  void GROUP_CONTENT_SENDERS;
  return [
    ["group.message.new", messageApplier(deps, "group.message.new")],
    ["group.message.edited", messageApplier(deps, "group.message.edited")],
    ["group.message.deleted", deletedApplier(deps)],
    ["group.reaction.set", reactionApplier(deps)],
    ["group.pin.set", pinApplier(deps)],
    ["group.receipt", receiptApplier(deps)],
  ];
}
