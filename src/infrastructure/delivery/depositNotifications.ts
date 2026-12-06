/**
 * What a mailbox pull owes the person, on Android.
 *
 * A `deposit` wake names nothing: no sender, no conversation, no kind — every
 * deposit push is the same. So the device composes from what it
 * OPENED: it notes where its rows stood before the pull (`mark`), pulls, and
 * reads what the pull added that a person is told of:
 *
 *  - a message from someone else in a DM or a PRIVATE group (and its rooms), not
 *    deleted, in a chat this account has not muted (the mute is the device's now) — one notification per chat, its newest message (the composer names it
 *    and never shows the text);
 *  - a message in a MUTED private group that mentions this account: it rings past
 *    the mute, as it did on `main`, and goes out as its own kind (`mention`) so
 *    the native composer's mute check lets it through;
 *  - a DM request that arrived (`requested_in`: a request carries no message), and a
 *    private group's INVITATION (a `glog.invite` laid in, which the teller is
 *    handed by name, `OpenedTeller.invitationLaidIn`): it carries no message either.
 *    Not the group's PENDING row: the follow projects it later, outside the pull (or
 *    never, when the follow fails), and the invitation was told when it arrived;
 *  - a PIN of a message in a DM or private group, made by someone else (as on
 *    `main`: "A message was pinned"), under the same mute rule as a message — a
 *    mention never lifts it. An unpin leaves no row and tells nothing.
 *
 * WHICH PATH DECIDES MUTE AND MENTION. For a PRIVATE group the wake is a `deposit`
 * (nothing names the group), so the message is OPENED on this device first and this
 * module reads the opened row: the mute (the chat's, or its parent group's for a
 * room) AND the mention (`metadata.mentioned_user_ids`, plaintext inside the sealed
 * body) are decided HERE, after the open, as `main` decided them on the server. The
 * native composer's own mute check (`WakeComposer`, `WakeDirectory.isMuted`) still
 * runs on what is posted, and stays the whole decision only for the wakes the server
 * still composes — a PUBLIC group's `message.new`, whose wake names ids and cannot
 * see a mention, so a mention does not ring past a mute there. A
 * `mention` post sets the flag that skips that check; nothing a peer sends can set
 * it, since it is built here from the opened row, never from a `tell` hint.
 *
 * Public groups are not read here at all: their messages never arrive as deposits.
 *
 * A receipt, a reaction, a control, an own device's copy: nothing. Read through
 * the WRITE connection (`getFresh`): the pull just committed what is read.
 */

import { knownPeerName } from "@/shared/formatters/userDisplay";
import { UNNAMED_GROUP_TITLE } from "@/infrastructure/notify/notificationDirectory";
import { readAtPositionSql } from "@/data/sql/unreadMessages";

/** Where this device's rows stood before a pull. */
export interface NotificationMark {
  messages: number;
  conversations: number;
  pins: number;
}

export interface OwedNotification {
  /**
   * What the person is told: a new message, a message that mentions them (it rings
   * past a mute), a request, a group invitation, or a pinned message.
   */
  kind: "message" | "mention" | "request" | "invitation" | "pin";
  /**
   * The conversation as a server wake names it: the chat that holds it, and for a ROOM's
   * message its GROUP (the composer titles it "Group · Room", mutes it by the group and
   * compares the group with the chat on screen, as it did for `main`'s wake).
   */
  conversationId: string;
  /** The room's conversation when the message is a room's (the tap opens it), else null. */
  roomConversationId: string | null;
  /** The chat's newest new message, or the pinned one; null for a request or an invitation (they carry none). */
  messageId: string | null;
  /**
   * Who wrote the message told (`message`, `mention`) or made the pin (`pin`), from the OPENED row:
   * the native composer names them in a GROUP ("Maria: New message"), which a server wake could
   * never do (it names no sender). For a `request` the person who asked (the PENDING row's
   * `invited_by`, written by the opened `dm.request`), for an `invitation` the inviter (the opened
   * `glog.invite`'s sender). Never any text.
   */
  senderUserId: string | null;
  /**
   * A `request`'s requester or an `invitation`'s inviter by the name this device KNOWS for them
   * (`knownPeerName`: a display name or a verified handle), read when the notification is posted.
   * ABSENT when the device knows none yet — a stranger's profile arrives through its door after
   * the request (`PROFILE_WANTED`) — so the composer says the generic text, never a placeholder
   * ("User") as if it were a name. The teller posts it again, in place, once the name lands
   * (`OpenedTeller.peopleChanged`). The posted directory is not read for it: it is rewritten
   * `NOTIFY_DIRECTORY_SETTLE_MS` after the pull's commit, after this post.
   */
  personName?: string;
  /**
   * An `invitation`'s group by the name this device holds for it, when it holds one: the
   * invitation names no group (its name is in the log the follow reads later), so it is present
   * only for a group this device already knew (a re-invitation). Absent otherwise.
   *
   * For a GROUP's `message`, `mention` or `pin`: the group's name as the chat list draws it
   * (`name || "Group"`, the directory's rule), ALWAYS present — the composer reads its presence
   * as "a group's", so a DM never carries it. And `personName` is then the writer's (or pinner's)
   * known name, for a DM the other person's: the title. Read from the opened rows at the post,
   * because the directory is rewritten `NOTIFY_DIRECTORY_SETTLE_MS` after the pull's commit: the
   * first message of a new member, a group renamed or a room created in the same pull, a chat the
   * pull laid in, had no names.
   */
  groupName?: string;
  /** A room's message or pin: the room's name, read like `groupName`. Absent otherwise. */
  roomName?: string;
}

/** A private group's invitation as it was laid in: the group, and who sent it (the opened sender). */
export interface LaidInInvitation {
  conversationId: string;
  inviterUserId: string;
}

export interface FreshReads {
  getFresh<T>(sql: string, args?: readonly (string | number | null)[]): Promise<T | null>;
  getAllFresh<T>(sql: string, args?: readonly (string | number | null)[]): Promise<T[]>;
}

/**
 * A chat this account muted: its own mute, or its parent group's when it is a room
 * (`WakeDirectory.isMuted`'s rule, applied to the opened row). A mute with no end is for
 * ever, an ended one mutes nothing. A DM has no `group_rooms` row, so the second branch
 * is empty for it. `chat` names the conversation id column the fragment tests.
 */
const mutedChat = (chat: string): string => `EXISTS (SELECT 1 FROM conversation_mutes cm
         WHERE cm.user_id = ?
           AND cm.conversation_id IN (${chat},
                 (SELECT gr.parent_group_id FROM group_rooms gr WHERE gr.conversation_id = ${chat}))
           AND (cm.muted_until IS NULL OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now')))`;

/**
 * The chats a deposit can tell of: a DM, and a private group or one of its rooms
 * (`sender-keys`; a room is a CHANNEL). A public group (`archive`) never arrives as a deposit.
 */
const TOLD_CHAT = (c: string): string => `(${c}.conversation_type = 'DIRECT'
       OR (${c}.conversation_type IN ('GROUP', 'CHANNEL') AND ${c}.crypto_model = 'sender-keys'))`;

const MARK_SQL = `SELECT
    (SELECT COALESCE(MAX(rowid), 0) FROM messages) AS messages,
    (SELECT COALESCE(MAX(rowid), 0) FROM conversations) AS conversations,
    (SELECT COALESCE(MAX(rowid), 0) FROM message_pins) AS pins`;

/**
 * A DM's or private group's messages newly pinned by someone else, in chats not muted. A pin lands
 * as an INSERT (a new rowid); an unpin deletes the row, so it can never be
 * owed. The rowid is the mark, as for messages: SQLite hands the next pin
 * max(rowid)+1, so a pin laid in after the mark is above it — except when the
 * newest pin was itself removed inside the same interval (its rowid is reused),
 * where the replacing pin is not told. A pin that replaces another of the same
 * message in place (the upsert's DO UPDATE) keeps its rowid and is not a new
 * pin.
 */
const NEW_PINS_SQL = `SELECT p.conversation_id, p.message_id, p.pinned_by AS sender_id,
        (SELECT gr.parent_group_id FROM group_rooms gr WHERE gr.conversation_id = p.conversation_id) AS parent_group_id
   FROM message_pins p
   JOIN conversations c ON c.conversation_id = p.conversation_id
  WHERE p.rowid > ? AND p.rowid <= ? AND p.pinned_by <> ?
    AND ${TOLD_CHAT("c")}
    AND NOT ${mutedChat("p.conversation_id")}
  ORDER BY p.rowid`;

/**
 * New messages from others in a DM or a private group, newest per chat last. A chat not
 * muted tells all of them; a muted PRIVATE group tells only the ones that mention this
 * account. `mention` is 1 for a message of a group whose `mentioned_user_ids` holds the
 * account (a DM has no mentions), and the row says it so the post can lift the native mute
 * check. `json_valid` first: a body whose metadata is not JSON mentions nobody, and
 * `json_each` of NULL is no rows.
 *
 * A message this account already READ is never told: the read may land before the message it
 * reads through (another of the account's devices read it, and its receipt opened first,
 * `readThrough.ts`), and the take-down of a chat read elsewhere (`noteOwnReadLanded`) ran before
 * this post existed, so nothing would ever take it down. A read position this
 * device does not hold tells as before (`readAtPositionSql`).
 */
const NEW_MESSAGES_SQL = `SELECT m.conversation_id, m.message_id, m.sender_id,
        (SELECT gr.parent_group_id FROM group_rooms gr WHERE gr.conversation_id = m.conversation_id) AS parent_group_id,
        CASE WHEN c.conversation_type <> 'DIRECT' AND EXISTS (
               SELECT 1 FROM json_each(
                 CASE WHEN m.metadata IS NOT NULL AND json_valid(m.metadata)
                      THEN json_extract(m.metadata, '$.mentioned_user_ids') END)
                WHERE value = ?)
             THEN 1 ELSE 0 END AS mention
   FROM messages m
   JOIN conversations c ON c.conversation_id = m.conversation_id
  WHERE m.rowid > ? AND m.rowid <= ? AND m.sender_id <> ? AND m.deleted_at IS NULL
    AND ${TOLD_CHAT("c")}
    AND (NOT ${mutedChat("m.conversation_id")}
         OR (c.conversation_type <> 'DIRECT' AND EXISTS (
               SELECT 1 FROM json_each(
                 CASE WHEN m.metadata IS NOT NULL AND json_valid(m.metadata)
                      THEN json_extract(m.metadata, '$.mentioned_user_ids') END)
                WHERE value = ?)))
    AND NOT EXISTS (SELECT 1 FROM conversation_participants me
                     WHERE me.conversation_id = m.conversation_id AND me.user_id = ?
                       AND ${readAtPositionSql("m.created_seq", "me")})
  ORDER BY m.rowid`;

/** DM requests to this account that the pull laid in, and who asked (`projectDm`'s `invited_by`). */
const NEW_REQUESTS_SQL = `SELECT c.conversation_id, me.invited_by AS requester_id
   FROM conversations c
   JOIN conversation_participants me
     ON me.conversation_id = c.conversation_id AND me.user_id = ?
  WHERE c.rowid > ? AND c.rowid <= ? AND c.conversation_type = 'DIRECT'
    AND me.acceptance_status = 'PENDING' AND me.left_at IS NULL
  ORDER BY c.rowid`;

/** The chat a row belongs to as a wake names it: a room's row names its group and the room. */
function chatOf(r: { conversation_id: string; parent_group_id: string | null }): {
  conversationId: string;
  roomConversationId: string | null;
} {
  return r.parent_group_id
    ? { conversationId: r.parent_group_id, roomConversationId: r.conversation_id }
    : { conversationId: r.conversation_id, roomConversationId: null };
}

/** The columns `knownPeerName` reads, for the people a request or an invitation names. */
const PEOPLE_SQL = `SELECT user_id, display_name, username, handle_verified_for, deleted_at
   FROM users WHERE user_id IN (SELECT value FROM json_each(?))`;

/** The groups an invitation names that this device holds a name for. */
const GROUP_NAMES_SQL = `SELECT conversation_id, name FROM conversations
  WHERE conversation_id IN (SELECT value FROM json_each(?)) AND name IS NOT NULL AND name <> ''`;

/** The chats a message, mention or pin is told in: their kind and name as this device holds them. */
const CHATS_SQL = `SELECT conversation_id, conversation_type, name FROM conversations
  WHERE conversation_id IN (SELECT value FROM json_each(?))`;

/** The rooms a message or pin is told in, by their own conversation id, and their names. */
const ROOM_NAMES_SQL = `SELECT conversation_id, name FROM group_rooms
  WHERE conversation_id IN (SELECT value FROM json_each(?))`;

type PersonRow = {
  user_id: string;
  display_name: string | null;
  username: string | null;
  handle_verified_for: string | null;
  deleted_at: string | null;
};

const isAsk = (n: OwedNotification): boolean => n.kind === "request" || n.kind === "invitation";

/**
 * What is told, with the names this device knows now, read through the write connection like
 * the rest of the teller's reads (the pull just committed them):
 *
 *  - a `request` or an `invitation`: `personName` (who asked, who invited) and an invitation's
 *    `groupName` when this device holds one;
 *  - a `message`, `mention` or `pin`: `personName` (the writer or pinner; for a DM the other
 *    person, the title), and for a group `groupName` and a room's `roomName`.
 *
 * A name this device does not know is left out (the composer then reads its directory, or says
 * the generic text), never a placeholder as if it were a name.
 */
export async function nameOwed(
  db: FreshReads,
  owed: readonly OwedNotification[],
): Promise<OwedNotification[]> {
  if (owed.length === 0) return [];
  const told = owed.filter(n => !isAsk(n));
  const people = [...new Set(owed.flatMap(n => (n.senderUserId ? [n.senderUserId] : [])))];
  const invited = [
    ...new Set(owed.filter(n => n.kind === "invitation").map(n => n.conversationId)),
  ];
  const chats = [...new Set(told.map(n => n.conversationId))];
  const rooms = [
    ...new Set(told.flatMap(n => (n.roomConversationId ? [n.roomConversationId] : []))),
  ];
  const peopleRows = people.length
    ? await db.getAllFresh<PersonRow>(PEOPLE_SQL, [JSON.stringify(people)])
    : [];
  const groupRows = invited.length
    ? await db.getAllFresh<{ conversation_id: string; name: string }>(GROUP_NAMES_SQL, [
        JSON.stringify(invited),
      ])
    : [];
  const chatRows = chats.length
    ? await db.getAllFresh<{
        conversation_id: string;
        conversation_type: string;
        name: string | null;
      }>(CHATS_SQL, [JSON.stringify(chats)])
    : [];
  const roomRows = rooms.length
    ? await db.getAllFresh<{ conversation_id: string; name: string }>(ROOM_NAMES_SQL, [
        JSON.stringify(rooms),
      ])
    : [];
  const personNames = new Map<string, string>();
  for (const u of peopleRows) {
    const name = knownPeerName(u);
    if (name !== null) personNames.set(u.user_id, name);
  }
  const invitedNames = new Map(groupRows.map(g => [g.conversation_id, g.name]));
  const chatOfId = new Map(chatRows.map(c => [c.conversation_id, c]));
  const roomNames = new Map(roomRows.map(r => [r.conversation_id, r.name]));
  return owed.map(n => {
    const personName = n.senderUserId ? personNames.get(n.senderUserId) : undefined;
    if (isAsk(n)) {
      const groupName = n.kind === "invitation" ? invitedNames.get(n.conversationId) : undefined;
      return {
        ...n,
        ...(personName !== undefined ? { personName } : {}),
        ...(groupName !== undefined ? { groupName } : {}),
      };
    }
    const chat = chatOfId.get(n.conversationId);
    // MUTATION: the group's name left to the directory — the first notification of a chat
    // the pull laid in (or renamed) is titled "AnChat", or by the old name.
    const groupName =
      chat && chat.conversation_type !== "DIRECT" ? chat.name || UNNAMED_GROUP_TITLE : undefined;
    const roomName = n.roomConversationId ? roomNames.get(n.roomConversationId) : undefined;
    return {
      ...n,
      ...(personName !== undefined ? { personName } : {}),
      ...(groupName !== undefined ? { groupName } : {}),
      ...(roomName ? { roomName } : {}),
    };
  });
}

/** This account's Settings "Notifications" switch, as the device holds it. */
const NOTIFICATIONS_SETTING_SQL = `SELECT notifications_enabled FROM user_settings WHERE user_id = ?`;

export async function notificationMark(db: FreshReads): Promise<NotificationMark> {
  const row = await db.getFresh<NotificationMark>(MARK_SQL);
  if (!row) throw new Error("notificationMark: the database answered no row");
  return { messages: row.messages, conversations: row.conversations, pins: row.pins };
}

/**
 * What the rows added after `from`, up to and including `to`, owe the person,
 * one per chat. Both ends are marks: a row is told by exactly one interval,
 * whichever pull laid it in (`openedTeller.ts`). `invitations` are the private
 * groups whose invitation was laid in since the last interval was told (the teller
 * keeps them: their row is not one an interval can hold); an invitation is told
 * whatever is muted, as on iOS (`DepositTeller`) and in the Android composer.
 * A request and an invitation carry the names the device knows (`nameOwed`).
 */
export async function owedNotifications(
  db: FreshReads,
  selfUserId: string,
  from: NotificationMark,
  to: NotificationMark,
  invitations: readonly LaidInInvitation[] = [],
): Promise<OwedNotification[]> {
  // The Settings "Notifications" switch: off tells nothing (a call is not a deposit, it
  // rings on its own path). The same rule as the server's push handlers
  // (oramahost/notificationsgate.go): no row, or no value, is ON; only an explicit 0 is
  // off. Seen on a phone: the deposits a pull laid in were told with the switch off.
  const setting = await db.getFresh<{ notifications_enabled: number | null }>(
    NOTIFICATIONS_SETTING_SQL,
    [selfUserId],
  );
  if (setting && setting.notifications_enabled === 0) return [];
  const requests = await db.getAllFresh<{
    conversation_id: string;
    requester_id: string | null;
  }>(NEW_REQUESTS_SQL, [selfUserId, from.conversations, to.conversations]);
  const messages = await db.getAllFresh<{
    conversation_id: string;
    message_id: string;
    sender_id: string;
    parent_group_id: string | null;
    mention: number;
  }>(NEW_MESSAGES_SQL, [
    selfUserId,
    from.messages,
    to.messages,
    selfUserId,
    selfUserId,
    selfUserId,
    // MUTATION: the read test dropped — a message read on another device before it landed here
    //   is posted, and stays in the tray.
    selfUserId,
  ]);
  const pins = await db.getAllFresh<{
    conversation_id: string;
    message_id: string;
    sender_id: string;
    parent_group_id: string | null;
  }>(NEW_PINS_SQL, [from.pins, to.pins, selfUserId, selfUserId]);
  const owed = new Map<string, OwedNotification>();
  for (const r of requests) {
    owed.set(`request\u0000${r.conversation_id}`, {
      kind: "request",
      conversationId: r.conversation_id,
      roomConversationId: null,
      messageId: null,
      senderUserId: r.requester_id,
    });
  }
  for (const i of invitations) {
    owed.set(`invitation\u0000${i.conversationId}`, {
      kind: "invitation",
      conversationId: i.conversationId,
      roomConversationId: null,
      messageId: null,
      senderUserId: i.inviterUserId,
    });
  }
  // A request's chat holds no message; a chat's newest message wins. A mention is told
  // as its own kind so it can ring past a mute; in a chat that is not muted it reads the
  // same as any message, so a burst is still one notification per chat.
  for (const m of messages) {
    owed.set(`message\u0000${m.conversation_id}`, {
      kind: m.mention === 1 ? "mention" : "message",
      ...chatOf(m),
      messageId: m.message_id,
      senderUserId: m.sender_id,
    });
  }
  // A pin is its own notification beside the chat's message one: its newest per chat.
  for (const p of pins) {
    owed.set(`pin\u0000${p.conversation_id}`, {
      kind: "pin",
      ...chatOf(p),
      messageId: p.message_id,
      senderUserId: p.sender_id,
    });
  }
  return nameOwed(db, [...owed.values()]);
}
