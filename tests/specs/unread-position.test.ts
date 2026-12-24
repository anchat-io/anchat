/**
 * The read POSITION is the fact, on real SQLite.
 *
 * In a DM and a private group the message and this account's own read are two deposits from two
 * senders, opened in any order. A receipt that opened first used to move nothing (it needed a held
 * message at or below its position) and was lost; a message that opened first was drawn unread,
 * ranked above every read chat, and dropped when the read came.
 *
 * RULE: every assertion traces to a sentence of `readThrough.ts`, `unreadMessages.ts`,
 * `ConversationParticipantRepository.advanceReadPosition` / `advanceReadCursor` /
 * `findUnreadBoundary`, `unreadDivider.ts boundaryFromRow` or `markAsRead.ts`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import { groupContentAppliers } from "@/infrastructure/delivery/groupEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { OWN_READ_LANDED } from "@/infrastructure/delivery/ownReadLanded";
import type {
  DepositApplier,
  GroupContentApplier,
  GroupMembershipSource,
} from "@/infrastructure/delivery/interfaces";
import {
  decodeDmEvent,
  encodeDmMessage,
  encodeDmReceipt,
  type DmContentEventType,
} from "@/data/crypto/v2/dmEvent";
import {
  encodeGroupMessage,
  encodeGroupReceipt,
  readGroupContent,
  type GroupContentEventType,
} from "@/data/crypto/v2/groupEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { boundaryFromRow } from "@/shared/unreadDivider";
import { byActivityThenRecency, type OrderedChatRow } from "@/shared/chatListOrder";
import { markAsRead } from "@/core/use-cases/messages/markAsRead";
import {
  notificationMark,
  owedNotifications,
} from "@/infrastructure/delivery/depositNotifications";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const CHAT = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const NOW_MS = Date.parse("2026-11-28T10:00:05.000Z");
const DEPOSITED_MIN = Math.floor(NOW_MS / 60_000);
const P = NOW_MS * POSITION_PER_MS + 5;

let f: LocalDbFixture;
let heard: unknown[];

const own = {
  async sealForSelf(text: string) {
    return `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`;
  },
  async openOwn(sealed: string) {
    return JSON.parse(Buffer.from(sealed.slice(5), "base64").toString());
  },
  async sealAttachmentKey(hex: string) {
    return `sealed-${hex}`;
  },
  async openAttachmentKey(s: string) {
    return s;
  },
};

function infra() {
  return {
    messageRepo: new MessageRepository(f.db as never),
    attachmentRepo: new AttachmentRepository(f.db as never),
    reactionRepo: new MessageReactionRepository(f.db as never),
    messagePinRepo: new MessagePinRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    directCrypto: own,
  };
}

async function setUp(type: "DIRECT" | "GROUP"): Promise<void> {
  f = await makeLocalDb();
  heard = [];
  f.emitter.declareCommand(OWN_READ_LANDED);
  f.emitter.on(OWN_READ_LANDED, p => heard.push(p));
  const conv = f.raw.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, last_message_at)
     VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?)`,
  );
  conv.run(CHAT, type, ME, null);
  // Another chat, read, its last message newer than anything below: the unread tier alone can
  // put CHAT above it.
  conv.run(OTHER, "DIRECT", ME, "2099-01-01T00:00:00.000Z");
  const part = f.raw.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
     VALUES (?, ?, ?, 'ACCEPTED', 't')`,
  );
  for (const user of [ME, PEER]) part.run(`p-${user}`, CHAT, user);
  part.run("p-other", OTHER, ME);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
}

afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

// ── What the chat list and the badge read ───────────────────────────────────

const unread = () => new MessageRepository(f.db as never).getTotalUnreadCount(ME);
const cursor = () =>
  f.raw
    .prepare(
      `SELECT last_read_message_id, last_read_seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CHAT, ME) as { last_read_message_id: string | null; last_read_seq: number | null };

/** The chat list's order of the two chats, CHAT's unread from the badge's count. */
async function order(): Promise<string[]> {
  const last = (id: string) =>
    (
      f.raw
        .prepare(`SELECT last_message_at FROM conversations WHERE conversation_id = ?`)
        .get(id) as { last_message_at: string | null }
    ).last_message_at ?? undefined;
  const rows: OrderedChatRow[] = [
    {
      conversation: { conversation_id: CHAT, created_at: "t", last_message_at: last(CHAT) },
      unreadCount: await unread(),
    },
    { conversation: { conversation_id: OTHER, created_at: "t", last_message_at: last(OTHER) } },
  ];
  return rows.sort(byActivityThenRecency).map(r => r.conversation.conversation_id!);
}

// ── A DM ────────────────────────────────────────────────────────────────────

function dmAppliers(): Map<DmContentEventType, DepositApplier> {
  return new Map(dmContentAppliers({ infra: () => infra() as never, selfUserId: () => ME }));
}

async function deliverDm(type: DmContentEventType, body: Uint8Array, sender: string) {
  await f.db.runInTransaction(tx =>
    dmAppliers()
      .get(type)!
      .apply(
        {
          type,
          eventId: "e".repeat(32),
          depositKind: 0x02,
          body: decodeDmEvent(body, 1),
          sender: { userId: sender, deviceId: "dev-1" },
          depositedMin: DEPOSITED_MIN,
          mailboxSeq: 1,
        },
        tx,
      ),
  );
}

const dmMessage = (messageId: string, position: number) =>
  encodeDmMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: PEER,
      conversationId: CHAT,
      messageId,
      versionId: "b".repeat(32),
      purpose: "message",
      sentAtMs: Math.floor(position / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "hi",
      position,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );
const dmReceipt = (readThrough: number, id = "5") =>
  encodeDmReceipt({ eventId: id.repeat(32), conversationId: CHAT, readThrough });

describe("a DM: this account's own read and the peer's message, in either order", () => {
  beforeEach(() => setUp("DIRECT"));

  it("receipt first: the position moves alone, and the message lands read, never ranked up", async () => {
    // This account's other device read through P (its own receipt, sender ME).
    await deliverDm("receipt", dmReceipt(P), ME);
    // MUTATION (readThrough.ts: return instead of advanceReadPosition): the position stays
    // unknown, and the message below lands unread 1, ranked above the read chat.
    expect(cursor()).toEqual({ last_read_message_id: null, last_read_seq: P });
    expect(await unread()).toBe(0);
    expect(await order()).toEqual([OTHER, CHAT]);
    // The chat's notifications here are owed their dismissal: nothing is unread.
    expect(heard).toEqual([{ conversationId: CHAT }]);

    await deliverDm("message.new", dmMessage("m-1", P), PEER);
    expect(await unread()).toBe(0);
    expect(await order()).toEqual([OTHER, CHAT]);
  });

  it("message first: unread 1, then 0 when the read lands", async () => {
    await deliverDm("message.new", dmMessage("m-1", P), PEER);
    expect(await unread()).toBe(1);
    await deliverDm("receipt", dmReceipt(P), ME);
    expect(await unread()).toBe(0);
    expect(cursor()).toEqual({ last_read_message_id: "m-1", last_read_seq: P });
  });

  it("an older receipt landing late never rewinds a position with no message", async () => {
    await deliverDm("receipt", dmReceipt(P + 10), ME);
    await deliverDm("receipt", dmReceipt(P, "6"), ME);
    // MUTATION (advanceReadPosition: the guard dropped): the late receipt rewinds to P.
    expect(cursor().last_read_seq).toBe(P + 10);
    // Nor does a cursor advance to a message below it (advanceReadCursor's guard).
    await deliverDm("message.new", dmMessage("m-1", P + 5), PEER);
    await f.db.runInTransaction(tx =>
      infra().participantRepo.advanceReadCursor(CHAT, ME, "m-1", null, tx),
    );
    // MUTATION (advanceReadCursor: `last_read_message_id IS NULL` alone): the cursor retreats.
    expect(cursor()).toEqual({ last_read_message_id: null, last_read_seq: P + 10 });
    // Nor does a whole copy of the row naming an older cursor (a snapshot, a membership event).
    await f.db.runInTransaction(tx =>
      infra().participantRepo.upsertFromSync(
        {
          participant_id: `p-${ME}`,
          conversation_id: CHAT,
          user_id: ME,
          role: "MEMBER",
          acceptance_status: "ACCEPTED",
          joined_at: "t",
          left_at: null,
          invited_by: null,
          requested_by: null,
          last_read_at: null,
          last_read_message_id: "m-1",
          last_read_seq: P + 5,
          join_seq: null,
          last_seen_reaction_at: null,
          last_seen_mention_at: null,
          ghost_trail_exempt: null,
          server_seq: 1,
        } as never,
        tx,
      ),
    );
    // MUTATION (upsertFromSync: "none here yet" without its position term): the copy rewinds.
    expect(cursor()).toEqual({ last_read_message_id: null, last_read_seq: P + 10 });
    // A message AT the position names the cursor message.
    await deliverDm("message.new", dmMessage("m-2", P + 10), PEER);
    await f.db.runInTransaction(tx =>
      infra().participantRepo.advanceReadCursor(CHAT, ME, "m-2", null, tx),
    );
    expect(cursor()).toEqual({ last_read_message_id: "m-2", last_read_seq: P + 10 });
  });

  it("a chat read to its newest message: the next read lands before its message, and the message lands read and untold", async () => {
    // On a phone (Pixel, signed out and in again): the chat was read here to m-1, its newest
    // message. The peer's m-2 and this account's read of it (on the iPhone) waited in the mailbox,
    // and the read opened first. The newest message held at or below the read is m-1 — the cursor's
    // own message — and the position stayed at m-1's, so m-2 landed unread and was notified.
    const P2 = P + 3 * POSITION_PER_MS;
    await deliverDm("message.new", dmMessage("m-1", P), PEER);
    await deliverDm("receipt", dmReceipt(P), ME);
    expect(cursor()).toEqual({ last_read_message_id: "m-1", last_read_seq: P });

    await deliverDm("receipt", dmReceipt(P2, "6"), ME);
    // MUTATION (advanceReadCursor: the same cursor keeps its position, `COALESCE(last_read_seq,
    //   pos)`): the read through P2 is lost here, and m-2 below lands unread 1 and is posted.
    expect(cursor()).toEqual({ last_read_message_id: "m-1", last_read_seq: P2 });
    // Nothing held was unread: the chat's notifications here go (`noteOwnReadLanded`).
    expect(heard).toContainEqual({ conversationId: CHAT });

    const mark = await notificationMark(f.db);
    await deliverDm("message.new", dmMessage("m-2", P2), PEER);
    expect(await unread()).toBe(0);
    expect(await owedNotifications(f.db, ME, mark, await notificationMark(f.db))).toEqual([]);

    // A message genuinely new after the read still counts, and is told.
    const next = await notificationMark(f.db);
    await deliverDm("message.new", dmMessage("m-3", P2 + 1), PEER);
    // MUTATION (every message landing after an own read counted read, whatever its position):
    //   m-3, past what was read, is never counted nor told.
    expect(await unread()).toBe(1);
    expect(
      (await owedNotifications(f.db, ME, next, await notificationMark(f.db))).map(n => n.messageId),
    ).toEqual(["m-3"]);
  });

  it("opening the chat queues no receipt for a message the position already read", async () => {
    await deliverDm("receipt", dmReceipt(P + 10), ME);
    await deliverDm("message.new", dmMessage("m-1", P), PEER);
    const r = infra();
    const out = await markAsRead(
      { conversationId: CHAT, userId: ME },
      {
        db: f.db as never,
        messageRepo: r.messageRepo,
        participantRepo: r.participantRepo,
        outbox: new OutboxRepository(f.db as never, ME),
      },
    );
    // MUTATION (markAsRead: the position check dropped, and a read that moved nothing still
    // queues): a dm.receipt for an older position.
    expect(out).toEqual({ markedCount: 0 });
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual({ n: 0 });
  });
});

// ── A private group ─────────────────────────────────────────────────────────

const membership: GroupMembershipSource = {
  head: async () => ({
    members: [
      { userId: ME, role: "OWNER", accepted: true, joinedAtSeq: 1 },
      { userId: PEER, role: "MEMBER", accepted: true, joinedAtSeq: 2 },
    ],
  }),
  removedAtMs: async () => null,
  knownBehind: async () => false,
  behindOnDepartures: async () => false,
  followUpReach: async () => ({ kind: "unknown" as const }),
  position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
};

function groupAppliers(): Map<GroupContentEventType, GroupContentApplier> {
  return new Map(
    groupContentAppliers({
      infra: () => infra() as never,
      membership,
      selfUserId: ME,
      onMessageCardKey: async () => undefined,
    }),
  );
}

async function deliverGroup(body: Uint8Array, sender: string) {
  const read = readGroupContent(body);
  await f.db.runInTransaction(tx =>
    groupAppliers()
      .get(read.type)!
      .apply(
        {
          type: read.type,
          eventId: "e".repeat(32),
          conversationId: CHAT,
          position: 1,
          depositKind: 0x20,
          body: read,
          sender: { userId: sender, deviceId: "dev-1" },
          sealedAtMs: NOW_MS,
          depositedMin: DEPOSITED_MIN,
          mailboxSeq: 1,
        },
        tx,
      ),
  );
}

const groupMessage = (messageId: string, position: number) =>
  encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: PEER,
      conversationId: CHAT,
      messageId,
      versionId: "b".repeat(32),
      purpose: "message",
      sentAtMs: Math.floor(position / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "hi group",
      position,
      logAt: { rev: 1, entryHash: "a".repeat(64) },
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );
const groupReceipt = (readThrough: number) =>
  encodeGroupReceipt({ eventId: "c".repeat(32), conversationId: CHAT, readThrough });

describe("a private group: the same two orders", () => {
  beforeEach(() => setUp("GROUP"));

  it("receipt first: unread 0 at every commit, said by name", async () => {
    await deliverGroup(groupReceipt(P), ME);
    // MUTATION (readThrough.ts: return instead of advanceReadPosition): unread 1 below.
    expect(cursor()).toEqual({ last_read_message_id: null, last_read_seq: P });
    expect(await unread()).toBe(0);
    expect(jest.mocked(logger.info).mock.calls).toContainEqual([
      "receipt.position_only",
      { plane: "group", moved: true, mailboxSeq: 1, senderUserId: ME },
    ]);
    await deliverGroup(groupMessage("m-1", P), PEER);
    expect(await unread()).toBe(0);
    expect(await order()).toEqual([OTHER, CHAT]);
  });

  it("message first: unread 1, then 0", async () => {
    await deliverGroup(groupMessage("m-1", P), PEER);
    expect(await unread()).toBe(1);
    await deliverGroup(groupReceipt(P), ME);
    expect(await unread()).toBe(0);
  });
});

// ── The readers, with no cursor message ─────────────────────────────────────

describe("every reader works from the position when the cursor message is NULL", () => {
  it("the divider goes after the position; unknowable and never-read stay apart", () => {
    // MUTATION (boundaryFromRow: the cursor message asked first): {kind:"unread"}.
    expect(boundaryFromRow({ cursor_id: null, cursor_seq: 42 })).toEqual({
      kind: "after",
      seq: 42,
    });
    expect(boundaryFromRow({ cursor_id: null, cursor_seq: null })).toEqual({ kind: "unread" });
    expect(boundaryFromRow({ cursor_id: "m", cursor_seq: null })).toEqual({ kind: "none" });
    expect(boundaryFromRow(null)).toEqual({ kind: "unread" });
  });

  describe("on SQLite", () => {
    beforeEach(() => setUp("GROUP"));

    it("a room's unread and the rooms' roll-up count from the position", async () => {
      const ROOM = "55555555-5555-4555-8555-555555555555";
      f.raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
           VALUES (?, 'CHANNEL', 'ACTIVE', ?, 't', 't')`,
        )
        .run(ROOM, ME);
      f.raw
        .prepare(
          `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', ?, ?, 'room', ?, 't')`,
        )
        .run(ROOM, CHAT, ME);
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, last_read_seq)
           VALUES ('p-room', ?, ?, 'ACCEPTED', 't', 20)`,
        )
        .run(ROOM, ME);
      const msg = f.raw.prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq, server_seq)
         VALUES (?, ?, ?, 'x', 't', ?, ?)`,
      );
      msg.run("r-10", ROOM, PEER, 10, 10);
      msg.run("r-20", ROOM, PEER, 20, 20);
      msg.run("r-30", ROOM, PEER, 30, 30);
      const repo = new MessageRepository(f.db as never);
      expect(await repo.getChildRoomUnreadByParentGroup(ME)).toEqual({ [CHAT]: 1 });
      expect(await repo.getTotalUnreadCount(ME)).toBe(1);
    });

    it("an unplaceable cursor message still counts nothing", async () => {
      f.raw
        .prepare(
          `UPDATE conversation_participants SET last_read_message_id = 'gone', last_read_seq = NULL
            WHERE conversation_id = ? AND user_id = ?`,
        )
        .run(CHAT, ME);
      await deliverGroup(groupMessage("m-1", P), PEER);
      expect(await unread()).toBe(0);
    });
  });
});

// ── One spelling ────────────────────────────────────────────────────────────

describe("the unread rule has one spelling", () => {
  it("no SQL in src asks for the cursor message to count unread", () => {
    const root = join(__dirname, "..", "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name)) files.push(p);
      }
    };
    walk(root);
    const offenders = files.filter(p =>
      /last_read_message_id IS NULL OR \w+\.created_seq > /.test(readFileSync(p, "utf8")),
    );
    // MUTATION: one of the seven sites spelled the old way — a position with no message counts
    // every message there as unread.
    expect(offenders).toEqual([]);
  });
});
