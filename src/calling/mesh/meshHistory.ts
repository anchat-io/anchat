/**
 * A group call in the Calls list (local): ONE entry per call, from this device's own rows. An
 * origin party's row
 * starts when the 1:1 call it grew from started (an escalated 1:1 call writes no
 * row of its own), so the entry covers the whole conversation; it lasts to the end
 * of this account's own part and names everyone this account was in the call
 * with. An added person's entry hangs on its DM with the one who added it.
 * Pure: rows in, the entry `getCallHistory` returns out (`toCallEntry` draws it).
 */

import type {
  GroupCallHistoryEntry,
  GroupCallPartyRow,
} from "@/data/repositories/GroupCallRepository";
import { meshDisplayName } from "./meshParticipants";

/** The person an entry shows: a name and the avatar context, from the local `users` row. */
export interface HistoryPerson {
  name: string;
  avatar: string | null;
  avatarEncryptionKey: string | null;
}

/** Whole seconds between two server times ("YYYY-MM-DD HH:MM:SS" or ISO), never negative. */
export function secondsBetween(from: string, to: string): number {
  const ms = Date.parse(asIso(to)) - Date.parse(asIso(from));
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 0;
}

/** SQLite's `YYYY-MM-DD HH:MM:SS` is UTC: read as such, never as local time. */
function asIso(t: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(t) ? `${t.replace(" ", "T")}Z` : t;
}

/**
 * How long this account was in the call: from the start of its part (an origin
 * party's 1:1 call, an invitee's join) to when it left or the call ended. A ring
 * never answered lasted nothing.
 */
export function ownSeconds(row: GroupCallHistoryEntry): number {
  const until = row.left_at ?? row.ended_at;
  if (!row.joined_at || !until) return 0;
  return secondsBetween(row.added_by === null ? row.started_at : row.joined_at, until);
}

/** The entry for one mesh call, in `getCallHistory`'s shape. */
export function meshHistoryEntry(
  row: GroupCallHistoryEntry,
  parties: readonly GroupCallPartyRow[],
  userId: string,
  personOf: (userId: string) => HistoryPerson,
) {
  const others = parties.filter(
    p => p.call_id === row.call_id && p.user_id !== userId && p.ever_joined === 1,
  );
  const answered = row.ever_joined === 1;
  const declined = row.left_reason === "DECLINED";
  const lead = row.added_by ?? others[0]?.user_id ?? null;
  const leadPerson = lead ? personOf(lead) : null;
  return {
    logId: row.call_id,
    callId: row.call_id,
    conversationId: row.conversation_id,
    callType: row.media,
    // Who rang whom: the added person was rung; an origin party's part is the
    // 1:1 call's, which it has whichever side placed it.
    direction: row.added_by !== null && row.added_by !== userId ? "INCOMING" : "OUTGOING",
    isGroupCall: true,
    isMesh: true,
    participantCount: others.length + 1,
    startedAt: new Date(asIso(row.started_at)).toISOString(),
    duration: ownSeconds(row),
    wasAnswered: answered,
    wasMissed: !answered && !declined,
    wasDeclined: !answered && declined,
    endReason: row.left_reason,
    otherUserId: lead,
    otherName: meshDisplayName(
      others.map(p => personOf(p.user_id).name),
      leadPerson?.name ?? "Someone",
    ),
    otherAvatar: leadPerson?.avatar ?? null,
    otherAvatarEncryptionKey: leadPerson?.avatarEncryptionKey ?? null,
    otherIsUserAvatar: !!leadPerson?.avatar && !!leadPerson.avatarEncryptionKey,
  };
}
