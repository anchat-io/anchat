/**
 * The open join requests of a group this device has just learned it administers.
 *
 * A pending request is admins-only data: its events ride the group's admins'
 * topic, which a newly promoted admin follows from 0 (startAdminTopic). That
 * replay brings what the events log still keeps — a week — and nothing of a
 * request opened before the request events moved there. So, the topic newly
 * followed after a promotion (GROUP_JOIN_REQUESTS_WANTED), the device reads the
 * group's participants as the server holds them now, through the read the server
 * already offers (`conversation.participants-snapshot`, which serves other
 * people's requests to an accepted owner or admin alone), and lays in its open
 * requests: the listed ones by the participant repository's seq rule, and the
 * others' open requests it holds that the read did not list removed — those at
 * or below the conversation seq the read stood at (`owner_seq`, read in the same
 * batch), never a request opened after it.
 *
 * A server that answers this caller is no admin (demoted since) lists no other
 * person's request, and the device then holds none: the same rule as a
 * demotion. A failure is the caller's to report; the replay still runs.
 *
 * It answers the requesters of the open requests it laid in: the people this
 * account now decides on, whose profiles are read afresh (`ProfileDistribution.requestsNowAdministered`).
 */

import { acceptanceStatusOf } from "@/data/sql/acceptedMember";
import {
  dropOthersOpenJoinRequests,
  type ConversationParticipantRepository,
  type ParticipantRole,
} from "@/data/repositories/ParticipantRoomRepositories";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

interface SnapshotParticipant {
  participant_id: string;
  user_id: string;
  role: ParticipantRole;
  acceptance_status: unknown;
  joined_at: string;
  left_at: string | null;
  invited_by: string | null;
  requested_by: string | null;
  server_seq: number | null;
}

export interface ReconcileGroupJoinRequestsDeps {
  rpc: {
    invoke: <Req, Res>(op: string, payload: Req) => Promise<Res>;
  };
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  participantRepo: Pick<ConversationParticipantRepository, "upsertFromSync">;
  selfUserId: string;
}

export async function reconcileGroupJoinRequests(
  deps: ReconcileGroupJoinRequestsDeps,
  conversationId: string,
): Promise<string[]> {
  const answer = await deps.rpc.invoke<
    { conversation_id: string },
    { participants?: SnapshotParticipant[]; owner_seq?: number | null }
  >("conversation.participants-snapshot", { conversation_id: conversationId });
  if (!Array.isArray(answer?.participants)) {
    throw new Error("conversation.participants-snapshot answered without its participants");
  }
  // The bound of what the read can say: without it, a request opened after the
  // read could not be told from one it closed.
  const readAt = answer.owner_seq;
  if (typeof readAt !== "number") {
    throw new Error("conversation.participants-snapshot answered without the seq it read at");
  }
  const open = answer.participants.filter(
    p =>
      p.user_id !== deps.selfUserId &&
      acceptanceStatusOf(p.acceptance_status) === "PENDING" &&
      p.requested_by === p.user_id &&
      p.left_at === null,
  );
  let dropped = 0;
  await deps.db.runInTransaction(async tx => {
    for (const p of open) {
      if (typeof p.server_seq !== "number") {
        throw new Error(
          `conversation.participants-snapshot listed the request of ${p.user_id} without its server_seq`,
        );
      }
      await deps.participantRepo.upsertFromSync(
        {
          participant_id: p.participant_id,
          conversation_id: conversationId,
          user_id: p.user_id,
          role: p.role,
          acceptance_status: "PENDING",
          joined_at: p.joined_at,
          left_at: null,
          invited_by: p.invited_by,
          requested_by: p.requested_by,
          last_read_at: null,
          last_read_message_id: null,
          last_read_seq: null,
          join_seq: null,
          last_seen_reaction_at: null,
          last_seen_mention_at: null,
          ghost_trail_exempt: null,
          server_seq: p.server_seq,
        },
        tx,
      );
    }
    dropped = await dropOthersOpenJoinRequests(tx, {
      conversationId,
      selfUserId: deps.selfUserId,
      keep: open.map(p => p.user_id),
      atOrBelowSeq: readAt,
    });
  });
  logger.info("group_join_requests.reconciled", {
    conversationId,
    open: open.length,
    dropped,
  });
  return open.map(p => p.user_id);
}
