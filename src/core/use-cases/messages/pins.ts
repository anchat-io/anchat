/**
 * pinMessage / unpinMessage — pin a message for EVERYONE in a thread.
 *
 * Local-first: the pin (or unpin) writes to message_pins optimistically and the
 * banner repaints immediately; the outbox carries `message.pin` / `message.unpin`
 * to the server, which enforces the permission gate, records the canonical pin,
 * and — for a pin — fires a push ("X pinned a message") whose deep-link target is
 * the pinned message (no inline SYSTEM notice — the banner already
 * shows what's pinned). The client never publishes or pushes.
 */

import { generateUUID } from "@/shared/uuid";
import type { LocalDb } from "@/infrastructure/db";
import type { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { pendingCreateJobOf } from "./queuedSend";
import { dmPeerOf } from "@/core/use-cases/dm/sendDm";
import { DM_PIN_OP, dmPinPayload } from "@/core/use-cases/dm/pinDm";
import { GRP_PIN_OP, grpPinPayload } from "@/core/use-cases/groups/grpPlanners";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";

interface PinMessageInput {
  conversationId: string;
  messageId: string;
  userId: string; // the pinner (must own the caller JWT server-side)
}

interface UnpinMessageInput {
  conversationId: string;
  messageId: string;
  userId: string; // the un-pinner
}

interface PinDeps {
  db: LocalDb;
  pinRepo: MessagePinRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

export async function pinMessage(
  input: PinMessageInput,
  deps: PinDeps,
): Promise<{ pinId: string }> {
  const pinId = generateUUID();
  const pinnedAt = (deps.now?.() ?? new Date()).toISOString();
  // Not before the message it pins: see `pendingCreateJobOf`.
  const createJob = await pendingCreateJobOf(deps.outbox, input.messageId);
  const peer = await dmPeerOf(deps.db, input.conversationId, input.userId);

  await deps.db.runInTransaction(async tx => {
    await deps.pinRepo.insertLocal(
      {
        pin_id: pinId,
        conversation_id: input.conversationId,
        message_id: input.messageId,
        pinned_by: input.userId,
        pinned_at: pinnedAt,
      },
      tx,
    );
    if (peer === null && (await isPrivateGroupIn(tx, input.conversationId))) {
      // A private group's pin is a `grp.pin` deposit to the members.
      await deps.outbox.enqueue(tx, {
        op: GRP_PIN_OP,
        idempotency_key: pinId,
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        payload: grpPinPayload({
          conversation_id: input.conversationId,
          message_id: input.messageId,
          pinned: true,
          pin_id: pinId,
          pinned_by: input.userId,
          pinned_at: pinnedAt,
        }),
      });
      return;
    }
    if (peer !== null) {
      // A DM's pin is the peer's to apply: a `pin.set` deposit.
      await deps.outbox.enqueue(tx, {
        op: DM_PIN_OP,
        idempotency_key: pinId,
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        payload: dmPinPayload({
          conversation_id: input.conversationId,
          peer_user_id: peer,
          message_id: input.messageId,
          pinned: true,
          pin_id: pinId,
          pinned_by: input.userId,
          pinned_at: pinnedAt,
        }),
      });
      return;
    }
    await deps.outbox.enqueue(tx, {
      op: "message.pin",
      idempotency_key: pinId,
      conversation_id: input.conversationId,
      parent_outbox_id: createJob,
      // Server requires pin_id, conversation_id, message_id, pinned_by, pinned_at
      // (serverless/message-pin/function.go). No name goes with it: the push is a
      // content-free wake. pinned_at comes from the client — the server's NowIso()
      // fallback is a frozen tinygo sentinel (same reason as reactions).
      payload: {
        pin_id: pinId,
        conversation_id: input.conversationId,
        message_id: input.messageId,
        pinned_by: input.userId,
        pinned_at: pinnedAt,
      },
    });
  });

  return { pinId };
}

export async function unpinMessage(input: UnpinMessageInput, deps: PinDeps): Promise<void> {
  const createJob = await pendingCreateJobOf(deps.outbox, input.messageId);
  const peer = await dmPeerOf(deps.db, input.conversationId, input.userId);
  await deps.db.runInTransaction(async tx => {
    await deps.pinRepo.deleteLocal(input.conversationId, input.messageId, tx);
    if (peer === null && (await isPrivateGroupIn(tx, input.conversationId))) {
      await deps.outbox.enqueue(tx, {
        op: GRP_PIN_OP,
        idempotency_key: generateUUID(),
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        payload: grpPinPayload({
          conversation_id: input.conversationId,
          message_id: input.messageId,
          pinned: false,
          pin_id: null,
          pinned_by: input.userId,
          pinned_at: (deps.now?.() ?? new Date()).toISOString(),
        }),
      });
      return;
    }
    if (peer !== null) {
      await deps.outbox.enqueue(tx, {
        op: DM_PIN_OP,
        idempotency_key: generateUUID(),
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        payload: dmPinPayload({
          conversation_id: input.conversationId,
          peer_user_id: peer,
          message_id: input.messageId,
          pinned: false,
          pin_id: null,
          pinned_by: input.userId,
          pinned_at: (deps.now?.() ?? new Date()).toISOString(),
        }),
      });
      return;
    }
    await deps.outbox.enqueue(tx, {
      op: "message.unpin",
      idempotency_key: generateUUID(),
      conversation_id: input.conversationId,
      parent_outbox_id: createJob,
      payload: {
        conversation_id: input.conversationId,
        message_id: input.messageId,
        unpinned_by: input.userId,
      },
    });
  });
}
