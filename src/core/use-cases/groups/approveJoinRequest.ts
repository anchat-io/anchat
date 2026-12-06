/**
 * An admin's answer "yes" to a join request.
 *
 * `approveOpenJoinRequestWithin`: in the caller's transaction, the requester's
 * row goes ACCEPTED only while it is still an open request, and only then are
 * the `join-request.approve` and the archive key hand-over queued. A second tap
 * on the same request (or an approval of one withdrawn, declined or approved
 * meanwhile) finds no open request and writes nothing — it never queues an
 * approval of someone the group already holds. A request withdrawn and made
 * again is open again, and is approved as a new one.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { admissionSigningRequest } from "@/core/use-cases/groupState/admissionSigning";
import { enqueueArchiveHandOver } from "@/core/use-cases/archive/handOverArchiveKey";
import { generateUUID } from "@/shared/uuid";

interface ApproveDeps {
  participantRepo: Pick<ConversationParticipantRepository, "acceptOpenJoinRequestLocal">;
  outbox: Pick<OutboxRepository, "enqueue">;
  /** `archiveHandOverDeps(...)`, from the repositories the caller holds. */
  handOver: Parameters<typeof enqueueArchiveHandOver>[2];
}

interface ApproveInput {
  conversationId: string;
  requesterUserId: string;
  at: string;
  /**
   * Epoch ms of the tap, for `archiveCrypto.admission_timing`: approve → rows
   * queued → sealed.
   */
  startedMs: number;
}

/**
 * Approves `requesterUserId`'s request in `tx` while it is open. false when
 * there was no open request to approve: nothing written, nothing queued.
 */
export async function approveOpenJoinRequestWithin(
  tx: Tx,
  input: ApproveInput,
  deps: ApproveDeps,
): Promise<boolean> {
  const { conversationId, requesterUserId, at } = input;
  const participantId = await deps.participantRepo.acceptOpenJoinRequestLocal(
    conversationId,
    requesterUserId,
    at,
    tx,
  );
  if (!participantId) return false;
  const approved = await deps.outbox.enqueue(tx, {
    // PER-ATTEMPT key (a fresh id). A fixed `${pid}:approve` key made a
    // re-approve (after a cancel→re-request cycle reused the same
    // participant_id) a silent outbox no-op (INSERT OR IGNORE) — the
    // approve never shipped. The server idemKey is
    // participant_id+":approve:"+nonce(=this key), so per-attempt here makes
    // the server per-attempt too; same-attempt retries reuse the row. Taps on
    // one request never reach here twice: the open-request flip above admits one.
    op: "join-request.approve",
    idempotency_key: `${participantId}:approve:${generateUUID()}`,
    conversation_id: conversationId,
    payload: {
      conversation_id: conversationId,
      participant_id: participantId,
      requester_user_id: requesterUserId,
      approved_at: at,
      // Approving is the moment this account authorises the requester to read
      // the group, so the chain moves with it — in the approval itself, signed
      // as the outbox sends it (admissionSigning).
      ...admissionSigningRequest(),
    },
  });
  // AND the archive key, for a public group. Approving a join request is the
  // main way anyone enters a public group, and the approver is the one device
  // certain to be awake at that moment — so it hands over the newest key it
  // holds rather than leaving the newcomer to ask and hope a holder is online.
  // Queued with the approval, sent once the server has it; nothing for a
  // conversation that is not an archive.
  await enqueueArchiveHandOver(
    tx,
    {
      conversationId,
      userIds: [requesterUserId],
      parentOutboxId: approved.outbox_id,
      startedMs: input.startedMs,
    },
    deps.handOver,
  );
  return true;
}
