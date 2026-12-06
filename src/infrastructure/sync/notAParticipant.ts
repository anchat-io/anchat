/**
 * The server's "you are not a participant of this conversation", by name.
 *
 * Every read a member makes of a conversation's keys, chain or participants
 * refuses a caller the server does not count in it: AUTH_FORBIDDEN with
 * `details.reason = "not_a_participant"` (oramahost `ReasonNotAParticipant`,
 * the reason the commit guards of the writes already give). It is one fact —
 * this account is not in the conversation — and it is read from the reason,
 * never from the message's words, and never from the code alone: AUTH_FORBIDDEN
 * also names refusals that say nothing about membership.
 */
import { RpcError } from "@/infrastructure/sync/types";

export const NOT_A_PARTICIPANT = "not_a_participant";

export function isNotAParticipantRefusal(err: unknown): boolean {
  return (
    err instanceof RpcError &&
    err.code === "AUTH_FORBIDDEN" &&
    err.details?.reason === NOT_A_PARTICIPANT
  );
}
