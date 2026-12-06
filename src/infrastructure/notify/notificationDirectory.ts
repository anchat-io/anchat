/**
 * The notification directory: the names a content-free push is
 * composed into on the device.
 *
 * A push carries ids only. The composers (the Android ntfy service, the iOS
 * Notification Service Extension) run with no JS and no database and never
 * decrypt, so the names they need are written here from the local database, in
 * the shape below, and sealed at rest by the native module (`anchat-notify`).
 *
 * NO SECOND NAMING RULE. A person is `peerDisplayName`, which is what every
 * screen draws: a vanished account, an unverified handle and a profile that has
 * not arrived all give the SAME text here as in the UI. A group is
 * `name || "Group"`, as the chat list draws it. A DIRECT conversation is named
 * for the other person.
 */

import { knownPeerName, peerDisplayName } from "@/shared/formatters/userDisplay";
import type { RingKeyEntry } from "@/data/crypto/v2/ringKey";

/** The directory's version: the composers refuse a file whose `v` they do not know. */
export const DIRECTORY_VERSION = 1;

/** What the chat list draws for a group that has no name. */
export const UNNAMED_GROUP_TITLE = "Group";

export type DirectoryConversationKind = "direct" | "group" | "room";

export interface DirectoryConversation {
  kind: DirectoryConversationKind;
  title: string;
  /** The group a room belongs to; present for `room` only. */
  parentGroupId?: string;
  /**
   * This account's mute of the conversation (the server no longer
   * reads mutes, so the device that composes the push decides). ABSENT = not
   * muted; `null` = muted for ever; an ISO instant = muted until then. An expired
   * instant stays in the file and means "not muted": the composer compares it to
   * its own clock at the wake, so an expiry needs no rewrite of the directory.
   * An old reader that does not know the field ignores it (no `v` bump).
   */
  mutedUntil?: string | null;
}

/**
 * What the iPhone extension needs to judge a `deposit` push: a deposit names
 * only who sent it (the outer layer opens to the sender's user id), so the directory is
 * also keyed by PERSON. `conversationId` is the DIRECT conversation with that person (the
 * chat a tap opens); `muted` is this device's own mute record of that conversation (the
 * server reads none). `muted_until` is respected twice: `muted` is false once the instant
 * has passed at the write, and `mutedUntil` rides along while the mute has an end, so the
 * extension compares it to its own clock at the wake and an expiry needs no rewrite.
 */
export interface DirectoryContact {
  conversationId: string;
  muted: boolean;
  /** The mute's end as an ISO instant; ABSENT when not muted or muted for ever. */
  mutedUntil?: string;
}

/**
 * A group the account is in, for the iPhone extension: a GROUP deposit names
 * its group in the clear (the payload's `group_id`), so the extension titles it with `name`
 * (`name || "Group"`, as the chat list draws it) and silences it by this device's own mute, in
 * the shape and with the meaning of a contact's (`DirectoryContact`). Never a message's text.
 */
export interface DirectoryGroup {
  name: string;
  muted: boolean;
  /** The mute's end as an ISO instant; ABSENT when not muted or muted for ever. */
  mutedUntil?: string;
}

/**
 * The app icon's badge as the app last set it, for the iPhone extension: a `deposit` push
 * carries no count, so the extension shows `count` plus what it told since `at`. `at` is the
 * moment the app set the badge (ms since the epoch); the extension starts its own count over when
 * it sees a different one, so it is rewritten on every badge set even if `count` did not change.
 * ABSENT on a build that does not share it (Android).
 */
export interface DirectoryBadgeBase {
  count: number;
  at: number;
}

export interface NotificationDirectory {
  v: typeof DIRECTORY_VERSION;
  conversations: Record<string, DirectoryConversation>;
  /** userId -> the name `peerDisplayName` gives. */
  users: Record<string, string>;
  /**
   * participantId -> userId, for the participants who are not members yet (a
   * request to join, an invitation) AND whose name this device knows: a
   * `join_request` wake names the request by its participant id, and this is how
   * the device finds who asked. A requester whose profile has not arrived (a join
   * requester shows nothing until its grant lands) is absent,
   * so the composers say the generic text instead of a placeholder as a name.
   */
  pendingParticipants: Record<string, string>;
  /** userId -> the DIRECT conversation with that person and its mute (`DirectoryContact`). */
  contacts: Record<string, DirectoryContact>;
  /** groupConversationId -> its name and this device's mute (`DirectoryGroup`). */
  groups: Record<string, DirectoryGroup>;
  /** The icon's badge base (`DirectoryBadgeBase`); absent when this build does not share one. */
  badgeBase?: DirectoryBadgeBase;
  /**
   * The keys a ring push is opened with: every `active` contact's `K_ring`, the
   * previous generation for 7 days, and the own key, sorted. Absent when the build shares none.
   */
  ringKeys?: RingKeyEntry[];
  /**
   * This device's mailbox for the account: a ring's seal binds it (its AAD), and the push names no
   * mailbox, so the opener reads it here. Present with `ringKeys` once the device has a mailbox.
   */
  ringMailboxId?: string;
}

/** What the push handlers open rings with; read apart from the database (`NotificationDirectoryWriter`). */
export interface DirectoryRing {
  mailboxId: string | null;
  keys: RingKeyEntry[];
}

/** The columns `peerDisplayName` reads, for a person the account shares a conversation with. */
export interface DirectoryUserRow {
  user_id: string;
  display_name: string | null;
  username: string | null;
  handle_verified_for: string | null;
  profile_state: string | null;
  deleted_at: string | null;
}

export interface DirectoryConversationRow {
  conversation_id: string;
  /** DIRECT | GROUP (a room is its own row). */
  conversation_type: string;
  name: string | null;
  /** The other person of a DIRECT conversation; null otherwise. */
  peer_user_id: string | null;
}

export interface DirectoryRoomRow {
  /** The room's own conversation id (the wake's `roomConversationId`). */
  room_conversation_id: string;
  parent_group_id: string;
  name: string;
}

export interface DirectoryPendingRow {
  participant_id: string;
  user_id: string;
}

export interface DirectoryMuteRow {
  conversation_id: string;
  /** NULL = for ever (`conversation_mutes.muted_until`). */
  muted_until: string | null;
}

export interface DirectorySnapshot {
  /** The clock at the read: a mute that ended before it is not a mute (`DirectoryContact`). */
  nowMs: number;
  /** The account's own mutes (the `mute` records' projection). */
  mutes: readonly DirectoryMuteRow[];
  conversations: readonly DirectoryConversationRow[];
  pending: readonly DirectoryPendingRow[];
  rooms: readonly DirectoryRoomRow[];
  users: readonly DirectoryUserRow[];
  /** The badge the app last set (iOS); absent when not shared. */
  badgeBase?: DirectoryBadgeBase;
  /** The ring keys and the mailbox; absent when this build shares none. */
  ring?: DirectoryRing;
}

function directTitle(
  row: DirectoryConversationRow,
  people: ReadonlyMap<string, DirectoryUserRow>,
): string {
  return peerDisplayName(row.peer_user_id ? people.get(row.peer_user_id) : undefined);
}

/** Builds the directory from what the database holds. Pure: no I/O. */
export function buildNotificationDirectory(snapshot: DirectorySnapshot): NotificationDirectory {
  const people = new Map(snapshot.users.map(u => [u.user_id, u]));
  const users: Record<string, string> = {};
  for (const u of snapshot.users) users[u.user_id] = peerDisplayName(u);

  const conversations: Record<string, DirectoryConversation> = {};
  for (const c of snapshot.conversations) {
    conversations[c.conversation_id] =
      c.conversation_type === "DIRECT"
        ? { kind: "direct", title: directTitle(c, people) }
        : { kind: "group", title: c.name || UNNAMED_GROUP_TITLE };
  }
  for (const r of snapshot.rooms) {
    conversations[r.room_conversation_id] = {
      kind: "room",
      title: r.name,
      parentGroupId: r.parent_group_id,
    };
  }
  // A mute rides on the entry it belongs to: a room's own mute on the room, the
  // group's on the group; the composer applies the parent rule (a room is muted
  // when its group is). A mute of a conversation the directory does not hold
  // names nothing a push can reach, so it is not written.
  for (const m of snapshot.mutes) {
    const entry = conversations[m.conversation_id];
    if (entry) entry.mutedUntil = m.muted_until;
  }
  const pendingParticipants = Object.fromEntries(
    snapshot.pending
      .filter(p => knownPeerName(people.get(p.user_id)) !== null)
      .map(p => [p.participant_id, p.user_id]),
  );
  return {
    v: DIRECTORY_VERSION,
    conversations,
    users,
    pendingParticipants,
    contacts: buildContacts(snapshot),
    groups: buildGroups(snapshot),
    ...(snapshot.badgeBase ? { badgeBase: snapshot.badgeBase } : {}),
    ...(snapshot.ring
      ? {
          ringKeys: snapshot.ring.keys,
          ...(snapshot.ring.mailboxId ? { ringMailboxId: snapshot.ring.mailboxId } : {}),
        }
      : {}),
  };
}

/** One entry per person the account has a DIRECT conversation with (the lowest id when two). */
function buildContacts(snapshot: DirectorySnapshot): Record<string, DirectoryContact> {
  const mutes = new Map(snapshot.mutes.map(m => [m.conversation_id, m.muted_until]));
  const contacts: Record<string, DirectoryContact> = {};
  const direct = snapshot.conversations
    .filter(c => c.conversation_type === "DIRECT" && c.peer_user_id)
    .sort((a, b) => (a.conversation_id < b.conversation_id ? -1 : 1));
  for (const c of direct) {
    const peer = c.peer_user_id as string;
    if (contacts[peer]) continue;
    contacts[peer] = {
      conversationId: c.conversation_id,
      ...muteOf(mutes, c.conversation_id, snapshot.nowMs),
    };
  }
  return contacts;
}

/** One entry per GROUP conversation the account is in: its name and this device's mute of it. */
function buildGroups(snapshot: DirectorySnapshot): Record<string, DirectoryGroup> {
  const mutes = new Map(snapshot.mutes.map(m => [m.conversation_id, m.muted_until]));
  const groups: Record<string, DirectoryGroup> = {};
  for (const c of snapshot.conversations) {
    if (c.conversation_type !== "GROUP") continue;
    groups[c.conversation_id] = {
      name: c.name || UNNAMED_GROUP_TITLE,
      ...muteOf(mutes, c.conversation_id, snapshot.nowMs),
    };
  }
  return groups;
}

/**
 * A conversation's mute as the extension reads it, ONE rule for a contact and a group: not muted
 * without a row, muted for ever for a NULL end, muted until an end that is still ahead of the
 * snapshot's clock (the extension compares it to its own again), and not muted once it has passed.
 */
function muteOf(
  mutes: ReadonlyMap<string, string | null>,
  conversationId: string,
  nowMs: number,
): { muted: boolean; mutedUntil?: string } {
  if (!mutes.has(conversationId)) return { muted: false };
  const until = mutes.get(conversationId) ?? null;
  if (until === null) return { muted: true };
  const end = Date.parse(until);
  if (Number.isNaN(end)) {
    throw new Error(`notification directory: a mute's end is not a time (${until})`);
  }
  return end > nowMs ? { muted: true, mutedUntil: until } : { muted: false };
}

/**
 * The text that is written. Keys are sorted so that the same content is the same
 * bytes: the writer skips a write whose text equals the last one it wrote.
 */
export function serializeNotificationDirectory(directory: NotificationDirectory): string {
  const sortedKeys = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.keys(record)
        .sort()
        .map(k => [k, record[k]]),
    );
  return JSON.stringify({
    v: directory.v,
    conversations: sortedKeys(directory.conversations),
    users: sortedKeys(directory.users),
    pendingParticipants: sortedKeys(directory.pendingParticipants),
    contacts: sortedKeys(directory.contacts),
    groups: sortedKeys(directory.groups),
    ...(directory.badgeBase
      ? { badgeBase: { count: directory.badgeBase.count, at: directory.badgeBase.at } }
      : {}),
    // Keys in a fixed order inside each entry, entries sorted by peer then generation.
    ...(directory.ringKeys
      ? {
          ringKeys: [...directory.ringKeys]
            .sort((a, b) =>
              a.peer_user_id === b.peer_user_id
                ? a.generation - b.generation
                : a.peer_user_id < b.peer_user_id
                  ? -1
                  : 1,
            )
            .map(k => ({ peer_user_id: k.peer_user_id, key: k.key, generation: k.generation })),
        }
      : {}),
    ...(directory.ringMailboxId ? { ringMailboxId: directory.ringMailboxId } : {}),
  });
}
