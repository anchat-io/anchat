/**
 * An account wake names a POSITION on its recipient's own topic, never a shared id.
 *
 * Apple, Google and the ntfy server see every wake: a conversation, message, Space or group id in
 * the wakes of a public group's members groups the members by it. So a wake about an item carries
 * `p`, the seq of the event it is about as it landed on THIS account's own topic
 * (`user/<uid>/account` for a security alert, `user/<uid>/feed` for every other type), and the
 * device reads the event there. The iPhone's extension reads it session-less (`mailbox-peek` with
 * `feed_seq`, `FeedPeek` in native/ios-nse); the app reads it here, with the account's session:
 * `sync.deltas {topic, since_seq: p - 1, limit: 1}`, the one event at `p`, mapped by the SAME table
 * as the server's projection (`oh.FeedItemOf`, serverless/oramahost/feedposition.go):
 *
 *   message.notice           conversationId (a room's PARENT group), roomConversationId, messageId
 *   conversation.created     conversationId
 *   space.started            conversationId, spaceId
 *   receipt.cursor.advanced  conversationId (the chat read, as read)
 *   account event naming a device  deviceId
 *   any other event          other
 *   nothing at that seq      absent
 *
 * Two facts, two names: `absent` (the topic holds nothing there: pruned, or never) and `other`
 * (an event a notification takes nothing from) are never one answer, and a read that failed is a
 * thrown error, never either.
 */

import { readAtPositionSql } from "@/data/sql/unreadMessages";

/** The wake types whose item is at a position, and only they. */
export const POSITION_WAKE_TYPES: ReadonlySet<string> = new Set([
  "message.new",
  "message.pinned",
  "group_invitation",
  "space_started",
  "badge.sync",
  "security_alert",
]);

/** The kind of the account's own topic a type's position is on. */
export function positionTopicOf(type: string): "feed" | "account" {
  return type === "security_alert" ? "account" : "feed";
}

/** A wake's position: its type carries one and `p` is a seq. Null otherwise. */
export function wakePositionOf(
  wake: Record<string, unknown> | null | undefined,
): { type: string; p: number } | null {
  const type = wake?.type;
  const p = wake?.p;
  if (typeof type !== "string" || !POSITION_WAKE_TYPES.has(type)) return null;
  if (typeof p !== "number" || !Number.isSafeInteger(p) || p < 1) return null;
  return { type, p };
}

/** The keys a resolved wake carries, as the composers and the tap read them. */
export interface WakeItemKeys {
  conversationId?: string;
  roomConversationId?: string;
  messageId?: string;
  spaceId?: string;
  deviceId?: string;
}

export type WakeItem =
  | { kind: "item"; type: string; keys: WakeItemKeys }
  | { kind: "absent" }
  | { kind: "other"; type: string };

/** One event of the account's own topic, as `sync.deltas` answers it. */
export interface OwnTopicEvent {
  seq: number;
  type: string;
  data: Record<string, unknown> | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * The projection: the event read at the position (null: nothing there) to what a notification is
 * composed from. `parentOf` answers a room's group (`group_rooms`), null for a conversation that
 * is no room.
 */
export async function wakeItemOf(
  topic: "feed" | "account",
  event: OwnTopicEvent | null,
  parentOf: (conversationId: string) => Promise<string | null>,
): Promise<WakeItem> {
  if (!event) return { kind: "absent" };
  const data = event.data ?? {};
  if (topic === "account") {
    const deviceId = str(data.device_id);
    return deviceId
      ? { kind: "item", type: event.type, keys: { deviceId } }
      : { kind: "other", type: event.type };
  }
  const conversationId = str(data.conversation_id);
  switch (event.type) {
    case "message.notice": {
      const messageId = str(data.message_id);
      if (!conversationId || !messageId) return { kind: "other", type: event.type };
      // MUTATION: the room left as the conversation — the tap opens a room with no group header.
      const parent = await parentOf(conversationId);
      return {
        kind: "item",
        type: event.type,
        keys: parent
          ? { conversationId: parent, roomConversationId: conversationId, messageId }
          : { conversationId, messageId },
      };
    }
    case "conversation.created":
    case "receipt.cursor.advanced":
      return conversationId
        ? { kind: "item", type: event.type, keys: { conversationId } }
        : { kind: "other", type: event.type };
    case "space.started": {
      const spaceId = str(data.space_id);
      return conversationId && spaceId
        ? { kind: "item", type: event.type, keys: { conversationId, spaceId } }
        : { kind: "other", type: event.type };
    }
    default:
      return { kind: "other", type: event.type };
  }
}

/** What reading a position takes: the account's session and its local database. */
export interface WakePositionReader {
  /** The event at `seq` of `topic` (one of the account's own), or null when none is there. */
  eventAt(topic: string, seq: number): Promise<OwnTopicEvent | null>;
  /**
   * The events of `topic` in (`after`, `through`], oldest first (at most `through - after`, which
   * the caller bounds). A position the topic does not hold is simply not in the answer.
   */
  eventsBetween(topic: string, after: number, through: number): Promise<OwnTopicEvent[]>;
  /** A room's group, from the local `group_rooms`; null for a conversation that is no room. */
  parentOf(conversationId: string): Promise<string | null>;
  /**
   * Whether this account turned notifications off for the conversation (its own participant
   * row) or for everything (its settings): the server's gates for a `message.new`
   * (message-push-handler `selectRecipients`), read from the local rows.
   */
  notificationsOff(userId: string, conversationId: string): Promise<boolean>;
  /**
   * Whether this account already READ the message, on this device or another of its own (a
   * sibling's read is applied here as the account's): its position (`createdSeq`, the feed
   * notice's, else the local row's) at or below the account's read position in the conversation
   * (a room's own row). False when either is unknown to this device: it is then told as before.
   */
  isRead(
    userId: string,
    conversationId: string,
    messageId: string,
    createdSeq: number | null,
  ): Promise<boolean>;
}

/** Reads the item of a wake at its position on `userId`'s own topic. A failed read throws. */
export async function resolveWakePosition(
  userId: string,
  position: { type: string; p: number },
  reader: WakePositionReader,
): Promise<WakeItem> {
  const topic = positionTopicOf(position.type);
  const event = await reader.eventAt(`user/${userId}/${topic}`, position.p);
  return wakeItemOf(topic, event, id => reader.parentOf(id));
}

/** The wake with the item's ids merged in, as the native composer and the tap read them. */
export function mergedWake(wake: Record<string, unknown>, item: WakeItem): Record<string, unknown> {
  return item.kind === "item" ? { ...wake, ...item.keys } : { ...wake };
}

/**
 * THE FEED CAUGHT UP. An FCM collapse key is the wake's type
 * (pushwake.go: never a conversation), so FCM keeps ONE pending `message.new` for a
 * phone it cannot reach and hands it the newest: a sleeping Play phone that missed messages in
 * three public groups wakes for one. The wake's `p` says where the newest is on the account's own
 * feed; the phone keeps the newest position it told (`feedToldThrough`, anchat-notify, per account)
 * and reads the feed between the two: every `message.notice` there is a message it was not told
 * of. Each is handed to the native composer as the wake it would have been (`p` its own
 * position), oldest first, and the composer judges each as a server wake (names, mute, setting)
 * and posts at most CATCH_UP_POSTED_MAX of them, the rest as one summary.
 *
 * What the server would not have woken for is left out, as it left it out: the account's own
 * messages (another of its devices wrote them), a conversation whose notifications this account
 * turned off, or all of them turned off. A mention rings past a conversation's switch on the
 * server, and a notice cannot show one: such a message is not caught up (named in `skipped.off`).
 *
 * And what this account already READ (`skipped.read`), the wake's own item included: a message
 * read on another device was taken down here when the read landed (`noteOwnReadLanded`), and
 * posting it again from the feed leaves a notification nothing takes down.
 * When the wake's own item is the one read, the newest message still told takes its place as the
 * one that may sound (the burst rule: only the newest sounds).
 *
 * Bounded: at most CATCH_UP_WINDOW positions behind the wake are read, in ONE `sync.deltas`
 * page; a longer gap is `clipped` and its older part is not told (the app's own sync shows it).
 */
export const CATCH_UP_WINDOW = 200;
/**
 * At most this many caught-up messages are posted one by one (the newest, the wake's own
 * included); every other shown one is counted in ONE summary ("N new messages"). Five (was 20): a phone back from a sleep showed a wall of notifications that buried the
 * newest; five are what the shade shows at a glance, and the summary says how many more there
 * are. The iPhone's twin is `FeedCatchUp.postedMax` (native/ios-nse/MailboxPeek.swift).
 */
export const CATCH_UP_POSTED_MAX = 5;

export interface FeedCatchUp {
  /** The wake's own item, read at its position (as `resolveWakePosition` answers it). */
  item: WakeItem;
  /** The wakes to post, oldest first: the gap's messages, then the wake's own (merged). */
  wakes: Record<string, unknown>[];
  /**
   * The notices left out, by why: the account's own, notifications off, already read (the wake's
   * own item included), unreadable.
   */
  skipped: { own: number; off: number; read: number; other: number };
  /** The gap was longer than CATCH_UP_WINDOW: its older part was not read. */
  clipped: boolean;
}

/**
 * Reads the account's feed from the position told last (`toldThrough`; null: none recorded, the
 * wake's own item alone) to the `message.new` wake's `p`, and answers the wakes to post.
 */
export async function catchUpFeed(
  userId: string,
  wake: Record<string, unknown>,
  p: number,
  toldThrough: number | null,
  reader: WakePositionReader,
): Promise<FeedCatchUp> {
  const topic = `user/${userId}/feed`;
  const floor = p - CATCH_UP_WINDOW;
  const after = toldThrough === null ? p - 1 : Math.max(toldThrough, floor);
  const clipped = toldThrough !== null && toldThrough < floor;
  const events = await reader.eventsBetween(topic, after, p);
  const atP = events.find(e => e.seq === p) ?? null;
  const item = await wakeItemOf("feed", atP, id => reader.parentOf(id));
  const skipped = { own: 0, off: 0, read: 0, other: 0 };
  const wakes: Record<string, unknown>[] = [];
  for (const event of events) {
    if (event.seq <= after || event.seq >= p || event.type !== "message.notice") continue;
    // MUTATION: the account's own messages caught up — a phone tells its owner what they wrote.
    if (str(event.data?.sender_id) === userId) {
      skipped.own++;
      continue;
    }
    const gapItem = await wakeItemOf("feed", event, id => reader.parentOf(id));
    if (gapItem.kind !== "item") {
      skipped.other++;
      continue;
    }
    // The server's gate is the conversation the message is in (a room's own row).
    const conversationId = str(event.data?.conversation_id) as string;
    // MUTATION: the switch not read — a conversation turned off rings for every missed message.
    if (await reader.notificationsOff(userId, conversationId)) {
      skipped.off++;
      continue;
    }
    // MUTATION: the read not asked — a message read on another device is posted again, quietly.
    if (await readAlready(userId, event, reader)) {
      skipped.read++;
      continue;
    }
    // Only the newest makes a sound: the rest of a burst shows quietly (the server's rule).
    wakes.push({ ...wake, p: event.seq, silent: true, ...gapItem.keys });
  }
  // MUTATION: the wake's own item posted though read — the wake of a message read elsewhere stays.
  if (item.kind === "item" && atP !== null && (await readAlready(userId, atP, reader))) {
    skipped.read++;
    // The newest message told takes the wake's place: it sounds as the wake would have.
    // MUTATION: left quiet — a burst whose newest was read elsewhere makes no sound at all.
    const newest = wakes.pop();
    if (newest !== undefined) {
      const { silent: _quiet, ...rest } = newest;
      wakes.push("silent" in wake ? { ...rest, silent: wake.silent } : rest);
    }
  } else {
    wakes.push({ ...mergedWake(wake, item), p });
  }
  return { item, wakes, skipped, clipped };
}

/** A feed `message.notice` this account already read (`WakePositionReader.isRead`). */
async function readAlready(
  userId: string,
  event: OwnTopicEvent,
  reader: WakePositionReader,
): Promise<boolean> {
  const conversationId = str(event.data?.conversation_id);
  const messageId = str(event.data?.message_id);
  if (event.type !== "message.notice" || !conversationId || !messageId) return false;
  const seq = event.data?.created_seq;
  const createdSeq = typeof seq === "number" && Number.isSafeInteger(seq) ? seq : null;
  return reader.isRead(userId, conversationId, messageId, createdSeq);
}

/** The stack parts a reader is made of. */
export interface WakePositionStack {
  rpc: {
    invoke<TIn, TOut>(op: string, payload: TIn, opts?: { timeoutMs?: number }): Promise<TOut>;
  };
  db: { getFresh<T>(sql: string, args?: readonly unknown[]): Promise<T | null> };
  /** This device's id for the account (`sync.deltas` judges a removed device by it). */
  deviceId: () => Promise<string | null>;
}

/** The read deadline of one position: a push's work, not a page of a catch-up. */
export const WAKE_POSITION_READ_MS = 10_000;

/**
 * The reader of a live or temporary stack: `sync.deltas` for the one event at the position, the
 * local `group_rooms` for a room's group. The answer's event is held to the position asked: a page
 * whose first event is past it means the topic holds nothing there (`absent`).
 */
export function stackWakeReader(stack: WakePositionStack): WakePositionReader {
  /** One `sync.deltas` page of the account's own topic: (`after`, `after + limit`]. */
  async function page(topic: string, after: number, limit: number): Promise<OwnTopicEvent[]> {
    const deviceId = await stack.deviceId();
    if (deviceId === null) throw new Error("wake position: this device has no identity yet");
    const answer = await stack.rpc.invoke<
      { topic: string; since_seq: number; limit: number; device_id: string },
      { events?: OwnTopicEvent[]; authorized?: boolean }
    >(
      "sync.deltas",
      { topic, since_seq: after, limit, device_id: deviceId },
      { timeoutMs: WAKE_POSITION_READ_MS },
    );
    // The account's own topic is always its own to read: a refusal is a fact to say, never
    // "nothing there".
    if (answer.authorized === false) throw new Error("wake position: the topic was refused");
    return answer.events ?? [];
  }
  return {
    async eventAt(topic, seq) {
      const event = (await page(topic, seq - 1, 1))[0];
      return event && event.seq === seq ? event : null;
    },
    async eventsBetween(topic, after, through) {
      if (through - after < 1 || through - after > CATCH_UP_WINDOW) {
        throw new Error(`wake position: a read of ${through - after} positions`);
      }
      const events = await page(topic, after, through - after);
      return events.filter(e => e.seq > after && e.seq <= through);
    },
    async notificationsOff(userId, conversationId) {
      const row = await stack.db.getFresh<{ off: number }>(
        `SELECT (EXISTS (SELECT 1 FROM user_settings WHERE user_id = ? AND notifications_enabled = 0)
              OR EXISTS (SELECT 1 FROM conversation_participants
                          WHERE conversation_id = ? AND user_id = ? AND notifications_enabled = 0)) AS off`,
        [userId, conversationId, userId],
      );
      if (row === null) throw new Error("wake position: the notification switches did not read");
      return row.off === 1;
    },
    async isRead(userId, conversationId, messageId, createdSeq) {
      // The notice's own position first (the server stamped it, `created_seq`); a message this
      // device holds answers for a notice without one.
      const row = await stack.db.getFresh<{ is_read: number }>(
        `SELECT EXISTS (
           SELECT 1 FROM conversation_participants me,
                  (SELECT COALESCE(?, (SELECT created_seq FROM messages WHERE message_id = ?)) AS seq) s
            WHERE me.conversation_id = ? AND me.user_id = ?
              AND ${readAtPositionSql("s.seq", "me")}) AS is_read`,
        [createdSeq, messageId, conversationId, userId],
      );
      if (row === null) throw new Error("wake position: the read position did not read");
      return row.is_read === 1;
    },
    async parentOf(conversationId) {
      const row = await stack.db.getFresh<{ parent_group_id: string }>(
        `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
        [conversationId],
      );
      return row?.parent_group_id ?? null;
    },
  };
}
