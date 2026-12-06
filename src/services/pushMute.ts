/**
 * Whether a group message push is for a chat this account muted (a mute is
 * the account's own sealed record, so the server pushes every member and the
 * device decides).
 *
 * `main`'s rule, which the server applied while it held DMs: a mute with no end is for
 * ever, an ended one mutes nothing, and a room is muted when the room OR its
 * group is. The Android composer applies the same rule from its directory
 * (`WakeDirectory.isMuted`); this is the iOS app's, for a push that arrives
 * while it runs. Behind, iOS shows the push as is until the notification
 * extension may compose.
 *
 * A mention does not ring through a mute HERE: this push carries ids
 * only, and deciding a mention needs the opened message. That is the rule of a
 * PUBLIC group's `message.new`, the one push the server still composes. A PRIVATE
 * group's message is a `deposit` wake instead: the device opens it and decides mute
 * and mention from the opened row (`depositNotifications.ts`), so a
 * mention there rings in a muted group on Android; on iOS until the notification
 * extension composes the placeholder shows as is, mute included.
 */
import type { MuteRow } from "@/data/repositories/ConversationMutePinRepositories";

/** The message types a mute silences: a message and a pin of one, as `main`. */
export const MUTABLE_PUSH_TYPES: ReadonlySet<string> = new Set(["message.new", "message.pinned"]);

export interface PushMuteReads {
  findByConvAndUser: (conversationId: string, userId: string) => Promise<MuteRow | null>;
}

function mutedAt(row: MuteRow | null, now: number): boolean {
  if (!row) return false;
  if (row.muted_until === null) return true;
  const until = Date.parse(row.muted_until);
  // A mute whose end does not read is still a mute the account set: silent,
  // as the Android composer decides it.
  return Number.isNaN(until) || until > now;
}

export async function pushIsMuted(
  mutes: PushMuteReads,
  userId: string,
  data: { type?: string; conversationId?: string; roomConversationId?: string },
  now: number = Date.now(),
): Promise<boolean> {
  if (!data.type || !MUTABLE_PUSH_TYPES.has(data.type)) return false;
  const ids = [data.conversationId, data.roomConversationId].filter((id): id is string => !!id);
  for (const id of ids) {
    // MUTATION: only the push's own conversation read — a muted group's room
    // keeps ringing, where `main` silenced it.
    if (mutedAt(await mutes.findByConvAndUser(id, userId), now)) return true;
  }
  return false;
}
