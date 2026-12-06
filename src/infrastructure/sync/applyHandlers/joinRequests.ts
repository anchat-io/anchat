/**
 * SyncEngine apply handlers — a group's join requests.
 *
 * A PENDING JOIN REQUEST IS ADMINS-ONLY DATA, as a ban is: the
 * events that open and close one ride the group's ADMINS' topic
 * (`group/<id>/admins`), which the server serves to the group's current owner and
 * admins alone, and never `conversation/<id>`, which every member syncs. A member
 * stored other people's requests from that topic, and once promoted showed one
 * the owner had long closed (oramahost/grouprequests.go).
 *
 * Event coverage, on the admins' topic:
 *   - join-request.created   the requester's row, PENDING
 *   - join-request.rejected  the row DECLINED and left (a reject, a ban's decline)
 *   - join-request.closed    the row PENDING and left (a withdrawal, or a removal
 *                            of the request through participant-remove)
 * (The approval's close, `join-request.approved`, is the new member's row, ACCEPTED,
 * and is the group topic's membership event too: applyParticipantUpserted.)
 *
 * Each payload is the participant row as the commit left it, `server_seq` the
 * conversation's seq stamped by the commit — the row's one axis, whichever topic
 * delivered it — laid in by the participant repository's seq rule. A malformed
 * event is a server bug and is thrown, never skipped: a skipped request is one an
 * admin never sees, or one that never closes.
 */

import {
  OPEN_JOIN_REQUEST_SQL,
  type ConversationParticipantRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { toParticipantRow } from "./groupsRooms";

export interface JoinRequestApplyDeps {
  participantRepo: Pick<ConversationParticipantRepository, "upsertFromSync">;
}

/**
 * A request is open on this device now (`{ conversationId, userId }`): `join-request.created`
 * applied, and the row as the commit left it is the requester's own, PENDING and not left. What
 * deciding on it needs starts here, after the commit: the requester's roster is read ahead of the
 * card it is sending, its mail that waited for a relation is judged again, and a want this
 * account sent it earlier stops holding the next one back. A command: the handler needs its
 * payload inside a catch-up's batch too.
 */
export const JOIN_REQUEST_OPENED = "join_request_opened";

/** The request event types on the admins' topic this module applies. */
export const JOIN_REQUEST_EVENTS = [
  "join-request.created",
  "join-request.rejected",
  "join-request.closed",
] as const;

function stated(data: Record<string, unknown>, type: string): void {
  for (const name of ["conversation_id", "user_id", "participant_id", "acceptance_status"]) {
    const v = data[name];
    if (typeof v !== "string" || v === "") throw new Error(`${type} without its ${name}`);
  }
  if (typeof data.server_seq !== "number") throw new Error(`${type} without its server_seq`);
}

export const applyJoinRequestRow =
  (deps: JoinRequestApplyDeps, type: string): ApplyHandler =>
  async (data, tx, event) => {
    stated(data, type);
    await deps.participantRepo.upsertFromSync(toParticipantRow(data, event), tx);
    if (type !== "join-request.created") return;
    const conversationId = data.conversation_id as string;
    const userId = data.user_id as string;
    // As the row stands after the seq rule: an older event than the row holds opens nothing.
    // MUTATION: said for every created event — a replayed request already closed here is read
    //   ahead and its requester's wants reset.
    const open = await tx.get<{ c: number }>(
      `SELECT 1 AS c FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ? AND ${OPEN_JOIN_REQUEST_SQL}`,
      [conversationId, userId],
    );
    if (open) tx.emit(JOIN_REQUEST_OPENED, { conversationId, userId });
  };

export function registerJoinRequestApplyHandlers(
  engine: SyncEngine,
  deps: JoinRequestApplyDeps,
): void {
  for (const type of JOIN_REQUEST_EVENTS) {
    engine.registerHandler(type, applyJoinRequestRow(deps, type));
  }
}
