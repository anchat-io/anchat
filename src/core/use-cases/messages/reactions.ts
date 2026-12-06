/**
 * toggleReaction — add / remove / change emoji on a message.
 */

import { generateUUID } from "@/shared/uuid";
import type { LocalDb } from "@/infrastructure/db";
import type { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { pendingCreateJobOf } from "./queuedSend";
import { dmPeerOf } from "@/core/use-cases/dm/sendDm";
import { DM_REACT_OP, dmReactPayload } from "@/core/use-cases/dm/reactDm";
import { GRP_REACT_OP, grpReactPayload } from "@/core/use-cases/groups/grpPlanners";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";

interface ToggleReactionInput {
  messageId: string;
  conversationId: string;
  userId: string;
  emoji: string;
}

interface ReactionDeps {
  db: LocalDb;
  reactionRepo: MessageReactionRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

/**
 * Three cases:
 *   1. existing match emoji → remove (DELETE)
 *   2. existing different emoji → replace (DELETE old + INSERT new)
 *   3. no existing → add (INSERT)
 */
export async function toggleReaction(
  input: ToggleReactionInput,
  deps: ReactionDeps,
): Promise<{ reactionId: string | null; action: "added" | "removed" | "replaced" }> {
  const existing = await deps.reactionRepo.findByMessageAndUser(input.messageId, input.userId);
  const ts = (deps.now?.() ?? new Date()).toISOString();
  // Not before the message it reacts to: see `pendingCreateJobOf`.
  const createJob = await pendingCreateJobOf(deps.outbox, input.messageId);

  // A DM's reaction is a VALUE deposited to the peer: one `dm.react`
  // row per act, saying what this person's reaction now is — a change of emoji
  // is one event, not a removal and an add.
  const peer = await dmPeerOf(deps.db, input.conversationId, input.userId);
  // A private group's reaction is the same VALUE deposited to every member (`grp.react`).
  const privateGroup =
    peer === null && (await isPrivateGroupIn(freshReader(deps.db), input.conversationId));
  if (peer !== null || privateGroup) {
    const removing = existing !== null && existing.emoji === input.emoji;
    const reactionId = removing ? null : generateUUID();
    await deps.db.runInTransaction(async tx => {
      if (removing) {
        await deps.reactionRepo.deleteLocal(
          existing.reaction_id,
          input.messageId,
          input.conversationId,
          tx,
        );
      } else {
        await deps.reactionRepo.insertLocal(
          {
            reaction_id: reactionId as string,
            message_id: input.messageId,
            user_id: input.userId,
            emoji: input.emoji,
            created_at: ts,
          },
          input.conversationId,
          tx,
        );
      }
      const value = {
        conversation_id: input.conversationId,
        message_id: input.messageId,
        user_id: input.userId,
        reaction_id: reactionId,
        emoji: removing ? null : input.emoji,
        created_at: ts,
      };
      await deps.outbox.enqueue(tx, {
        op: privateGroup ? GRP_REACT_OP : DM_REACT_OP,
        idempotency_key: `${input.messageId}:react:${generateUUID()}`,
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        payload: privateGroup
          ? grpReactPayload(value)
          : dmReactPayload({ ...value, peer_user_id: peer as string }),
      });
    });
    return {
      reactionId,
      action: removing ? "removed" : existing ? "replaced" : "added",
    };
  }

  // Case 1: same emoji → remove
  if (existing && existing.emoji === input.emoji) {
    await deps.db.runInTransaction(async tx => {
      await deps.reactionRepo.deleteLocal(
        existing.reaction_id,
        input.messageId,
        input.conversationId,
        tx,
      );
      await deps.outbox.enqueue(tx, {
        op: "reaction.remove",
        // The key names THIS removal: the reaction's id is every device's.
        idempotency_key: `${existing.reaction_id}:remove:${generateUUID()}`,
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        // Server requires conversation_id, message_id, user_id, emoji
        // (verified in serverless/reaction-remove/function.go:24-27). The
        // outbox-row's conversation_id is metadata; the RPC payload is
        // what gets `oh.ReadStdin`'d server-side, so all fields must be
        // duplicated here. emoji = the OLD reaction's emoji, since this
        // path removes `existing`, not the input.
        payload: {
          reaction_id: existing.reaction_id,
          message_id: input.messageId,
          conversation_id: input.conversationId,
          user_id: input.userId,
          emoji: existing.emoji,
        },
      });
    });
    return { reactionId: null, action: "removed" };
  }

  // Cases 2 & 3 share the INSERT — case 2 also DELETEs first, with a parent-dep
  // ordering for the outbox so the server sees REMOVE before ADD.
  const newReactionId = generateUUID();
  const action = existing ? "replaced" : "added";

  await deps.db.runInTransaction(async tx => {
    // The message's own job first; a replace puts its REMOVE between (the
    // add waits for the remove, which waits for the message).
    let parentOutboxId: string | undefined = createJob;
    if (existing) {
      await deps.reactionRepo.deleteLocal(
        existing.reaction_id,
        input.messageId,
        input.conversationId,
        tx,
      );
      const removeOp = await deps.outbox.enqueue(tx, {
        op: "reaction.remove",
        // The key names THIS removal: the reaction's id is every device's.
        idempotency_key: `${existing.reaction_id}:remove:${generateUUID()}`,
        conversation_id: input.conversationId,
        parent_outbox_id: createJob,
        payload: {
          reaction_id: existing.reaction_id,
          message_id: input.messageId,
          conversation_id: input.conversationId,
          user_id: input.userId,
          emoji: existing.emoji,
        },
      });
      parentOutboxId = removeOp.outbox_id;
    }
    await deps.reactionRepo.insertLocal(
      {
        reaction_id: newReactionId,
        message_id: input.messageId,
        user_id: input.userId,
        emoji: input.emoji,
        created_at: ts,
      },
      input.conversationId,
      tx,
    );
    await deps.outbox.enqueue(tx, {
      op: "reaction.add",
      idempotency_key: newReactionId,
      conversation_id: input.conversationId,
      parent_outbox_id: parentOutboxId,
      // Server requires reaction_id, message_id, conversation_id, user_id,
      // emoji, created_at (verified in serverless/reaction-add/function.go:28-32).
      // created_at MUST come from the client — server's `oh.NowIso()` fallback
      // returns a 2022-01-01 sentinel under tinygo wasm (time.Now() frozen at
      // build time), which then equals every previous reaction's created_at
      // and breaks unread-badge filtering on receivers.
      payload: {
        reaction_id: newReactionId,
        message_id: input.messageId,
        conversation_id: input.conversationId,
        user_id: input.userId,
        emoji: input.emoji,
        created_at: ts,
      },
    });
  });

  return { reactionId: newReactionId, action };
}
