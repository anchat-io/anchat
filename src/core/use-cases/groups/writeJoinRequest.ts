/**
 * What asking to join a public group writes on this device, in one transaction: the group's row
 * if this device does not hold it, this account's own PENDING row asked by itself, and the
 * `join-request.create` the outbox ships.
 *
 * Apart from the screen that calls it (`useJoinRequest`), so that what follows a request — the
 * server's answer naming the admins, the relation it gives, the card that goes to them — is
 * exercised over the rows this write really leaves, not over rows a spec arranged by hand.
 */
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { IOutboxRepository, OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { ownPublishToFollow } from "@/core/use-cases/profile/reconcileOwnProfile";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import type { Tx } from "@/infrastructure/db";
import { generateUUID } from "@/shared/uuid";

export interface WriteJoinRequestDeps {
  conversationRepo: Pick<ConversationRepository, "upsertFromSync">;
  participantRepo: Pick<ConversationParticipantRepository, "insertLocal">;
  outboxRepo: Pick<IOutboxRepository, "enqueue"> &
    Pick<OutboxRepository, "latestUnsettledOrParkedOf" | "latestPendingOf">;
  /** The account's own profile root: whether a first publish can be queued for the request to follow. */
  profileKeyRepo: Pick<ProfileKeyRepository, "getOwn">;
}

export interface JoinRequestWrite {
  conversationId: string;
  userId: string;
  /** The row this account already holds in the group (a re-request reuses it), or a fresh id. */
  participantId: string;
  requestedAt: string;
  /** Whether this device holds the group's row already. */
  heldLocally: boolean;
  /** The group as discovery answered it: stored when this device holds no row of it. */
  discovered?: Record<string, unknown> | null;
}

export async function writeJoinRequest(
  deps: WriteJoinRequestDeps,
  input: JoinRequestWrite,
  tx: Tx,
): Promise<void> {
  const { conversationId, userId, participantId, requestedAt } = input;
  // Persist the discovered group locally if it wasn't already, so the
  // PENDING participant row points at a real conversation row (chat list
  // / requests UI render against it). The server join-request-create is
  // still the authoritative existence check. Also over the tombstone of
  // a group this device erased when the user left it: that
  // row has no name any more, and the approval brings none back.
  if (
    input.discovered &&
    (!input.heldLocally || (await isConversationClosed(tx, conversationId)))
  ) {
    await deps.conversationRepo.upsertFromSync(
      { ...(input.discovered as object), conversation_id: conversationId },
      tx,
    );
  }
  await deps.participantRepo.insertLocal(
    {
      participant_id: participantId,
      conversation_id: conversationId,
      user_id: userId,
      role: "MEMBER",
      acceptance_status: "PENDING",
      joined_at: requestedAt,
      left_at: null,
      invited_by: null,
      requested_by: userId,
      last_read_at: null,
    },
    tx,
  );
  // The admins read who is asking when the request reaches them: an account with no profile on
  // the server yet sends it behind its publish (`ownPublishToFollow`).
  // MUTATION: no parent — the request lands first and the admins read "nobody", for good.
  const parent = await ownPublishToFollow(tx, userId, {
    outbox: deps.outboxRepo,
    keys: deps.profileKeyRepo,
  });
  await deps.outboxRepo.enqueue(tx, {
    // PER-ATTEMPT key (a fresh id). The outbox dedupes on
    // (op, idempotency_key) via INSERT OR IGNORE, so a fixed key made a
    // RE-request after cancel/decline a silent no-op (the original
    // SYNCED row already held the key) — it never shipped. A re-request
    // is a distinct attempt; retries of the SAME attempt reuse the same
    // outbox row (not re-enqueued), so per-attempt keying is correct.
    op: "join-request.create",
    idempotency_key: `join-request:${conversationId}:${userId}:${generateUUID()}`,
    conversation_id: conversationId,
    parent_outbox_id: parent ?? undefined,
    payload: {
      conversation_id: conversationId,
      user_id: userId,
      participant_id: participantId,
      requested_at: requestedAt,
    },
  });
}
