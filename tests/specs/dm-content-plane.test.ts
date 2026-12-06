/**
 * The DM content plane end to end on this device, on real
 * SQLite: the tap queues `dm.*` and never an RPC; the planner places a message
 * on the author's clock and hands the scheduler its event; the outcome of the
 * deposits settles the bubble; and on the receiving side each applier writes
 * what the event says — or drops it, by name, without throwing (a throw would
 * roll back the session step the open made).
 *
 * The transport (scheduler, door sockets, pipeline) is not here: the
 * planners and appliers are driven through their pinned seams (`DmRowPlanner`,
 * `DepositApplier`). `dm_clock` and `conversations.seq_domain` are local
 * migration 0207's, applied with the others.
 */
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { editMessage } from "@/core/use-cases/messages/editMessage";
import { deleteMessage } from "@/core/use-cases/messages/deleteMessage";
import { toggleReaction } from "@/core/use-cases/messages/reactions";
import { pinMessage } from "@/core/use-cases/messages/pins";
import { markAsRead } from "@/core/use-cases/messages/markAsRead";
import { dmContentPlanners } from "@/core/use-cases/dm/registrations";
import {
  DM_DEPOSITS_REFUSED,
  DmRowMootError,
  type DmPlannerDeps,
} from "@/core/use-cases/dm/sendDm";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import { SEND_REFUSED, sendAgainOffered } from "@/shared/sendFailure";
import { messageFailureNote } from "@/shared/errorMessages";
import type { DepositApplier, DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import {
  encodeDmDeleted,
  encodeDmMessage,
  encodeDmPinSet,
  encodeDmReactionSet,
  encodeDmReceipt,
  readDmEvent,
  decodeDmEvent,
  type DmContentEventType,
} from "@/data/crypto/v2/dmEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const DM = "33333333-3333-4333-8333-333333333333";
const SENT_AT = "2026-10-28T10:00:00.000Z";
const NOW_MS = Date.parse("2026-10-28T10:00:05.000Z");
const DEPOSITED_MIN = Math.floor(NOW_MS / 60_000);
const VERSION = "a".repeat(32);

let f: LocalDbFixture;
let warn: jest.SpyInstance;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(DM, ME);
  for (const user of [ME, PEER]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`p-${user}`, DM, user);
  }
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

// ── This device's own copy, faked at its port ──────────────────────────────

const own = {
  async sealForSelf(text: string, linkPreview?: unknown, attachmentKeys?: unknown) {
    return `self:${Buffer.from(JSON.stringify({ text, linkPreview, attachmentKeys })).toString("base64")}`;
  },
  async openOwn(sealed: string) {
    return JSON.parse(Buffer.from(sealed.slice(5), "base64").toString());
  },
  async sealAttachmentKey(hex: string) {
    return `sealed-${hex}`;
  },
  async openAttachmentKey(sealed: string) {
    return sealed;
  },
};

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  reactionRepo: new MessageReactionRepository(f.db as never),
  pinRepo: new MessagePinRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
  participantRepo: new ConversationParticipantRepository(f.db as never),
});

const send = (over: Record<string, unknown> = {}) =>
  sendTextMessage(
    {
      conversationId: DM,
      conversationType: "DIRECT",
      recipientUserId: PEER,
      userId: ME,
      text: "hello",
      messageId: "m-1",
      sentAt: SENT_AT,
      versionId: VERSION,
      ...over,
    } as never,
    { db: f.db, encryption: {} as never, directCrypto: own as never, ...repos() },
  );

const ops = () =>
  (f.raw.prepare(`SELECT op FROM outbox ORDER BY rowid`).all() as Array<{ op: string }>).map(
    r => r.op,
  );
const row = (op: string): OutboxRow =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = ? ORDER BY rowid DESC LIMIT 1`).get(op) as never;
const message = (id = "m-1") =>
  f.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(id) as
    | {
        client_status: string;
        client_failed_reason: string | null;
        created_seq: number | null;
        server_seq: number | null;
        encrypted_content: string;
        deleted_at: string | null;
        version_id: string;
        metadata: string | null;
      }
    | undefined;
const ranges = () =>
  f.raw
    .prepare(`SELECT from_seq, to_seq FROM message_ranges WHERE conversation_id = ?`)
    .all(DM) as Array<{ from_seq: number; to_seq: number }>;

function planners(now = NOW_MS): Map<string, DmRowPlanner> {
  const r = repos();
  const deps: DmPlannerDeps = {
    messageRepo: r.messageRepo,
    reactionRepo: r.reactionRepo,
    pinRepo: r.pinRepo,
    outbox: r.outbox,
    directCrypto: own as never,
    now: () => now,
  };
  return new Map(dmContentPlanners(deps));
}

const plan = (op: string, now = NOW_MS) =>
  f.db.runInTransaction(tx => planners(now).get(op)!.plan(row(op), tx));
const settle = (op: string, outcome: "sent" | "refused" | "parked", refusal?: string) =>
  f.db.runInTransaction(tx => planners().get(op)!.onPeerJobsSettled(row(op), outcome, tx, refusal));

// ── The tap ─────────────────────────────────────────────────────────────────

describe("a DIRECT act queues deposits, never an RPC", () => {
  it("queues one dm.* row per act, each naming the peer", async () => {
    await send();
    await editMessage(
      {
        messageId: "m-1",
        newText: "edited",
        userId: ME,
        conversationType: "DIRECT",
        recipientUserId: PEER,
      },
      {
        db: f.db,
        directCrypto: own as never,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        now: () => new Date(NOW_MS),
      },
    );
    const r = repos();
    await toggleReaction(
      { messageId: "m-1", conversationId: DM, userId: ME, emoji: "👍" },
      { db: f.db, reactionRepo: r.reactionRepo, outbox: r.outbox },
    );
    await pinMessage(
      { conversationId: DM, messageId: "m-1", userId: ME },
      { db: f.db, pinRepo: r.pinRepo, outbox: r.outbox },
    );
    // MUTATION: a DIRECT branch put back on message.create — the server learns the pair.
    expect(ops()).toEqual(["dm.send", "dm.edit", "dm.react", "dm.pin"]);
    for (const op of ops()) {
      expect(JSON.parse(row(op).payload).peer_user_id).toBe(PEER);
    }
    // Every act about the message waits for the message's own send.
    const sendId = row("dm.send").outbox_id;
    for (const op of ["dm.edit", "dm.react", "dm.pin"]) {
      expect(row(op).parent_outbox_id).toBe(sendId);
    }
  });

  it("takes back a message whose send was never planned, and tells the peer nothing", async () => {
    await send();
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        discardSealed: async () => {},
      },
    );
    // MUTATION: the dm.send take-back dropped — a delete deposit for a message nobody got.
    expect(message()).toBeUndefined();
    expect(ops()).toEqual([]);
  });

  it("deletes a planned message for everyone with one deposit row", async () => {
    await send();
    await plan("dm.send");
    await deleteMessage(
      { messageId: "m-1", userId: ME, userRole: "MEMBER" },
      {
        db: f.db,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        discardSealed: async () => {},
      },
    );
    expect(ops()).toEqual(["dm.send", "dm.delete"]);
    expect(JSON.parse(row("dm.delete").payload)).toMatchObject({
      message_ids: ["m-1"],
      peer_user_id: PEER,
    });
  });
});

// ── The plan and its outcome ───────────────────────────────────────────────

describe("the plan places the message on the author's clock", () => {
  it("writes the position on the row, holds [0, p], and hands the event over", async () => {
    await send();
    const out = await plan("dm.send");
    const p = NOW_MS * POSITION_PER_MS;
    expect(out.position).toBe(p);
    expect(out.peers).toEqual([PEER]);
    expect(out.ownCopy).toBe(true);
    // MUTATION: the placement dropped — the row stays unplaced and outside every range.
    expect(message()).toMatchObject({ created_seq: p, server_seq: p, client_status: "PENDING" });
    expect(ranges()).toEqual([{ from_seq: 0, to_seq: p }]);
    const read = readDmEvent(out.event.body, 1);
    expect(read.type).toBe("message.new");
    if (read.type !== "message.new") throw new Error("unreachable");
    expect(read.bound.fields).toMatchObject({
      senderUserId: ME,
      messageId: "m-1",
      versionId: VERSION,
    });
    expect(read.bound.body).toMatchObject({
      text: "hello",
      position: p,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    });
  });

  it("draws the position once: a plan run again places the same act at the same place", async () => {
    await send();
    const first = await plan("dm.send");
    // MUTATION: the position not kept in the payload — a re-plan draws a second one.
    const again = await plan("dm.send", NOW_MS + 10_000);
    expect(again.position).toBe(first.position);
    expect(JSON.parse(row("dm.send").payload).position).toBe(first.position);
  });

  it("says by name that a message deleted before its plan has nothing to deposit", async () => {
    await send();
    f.raw.prepare(`UPDATE messages SET deleted_at = 't' WHERE message_id = 'm-1'`).run();
    await expect(plan("dm.send")).rejects.toBeInstanceOf(DmRowMootError);
  });

  it.each([
    ["sent", "SENT", null],
    ["refused", "FAILED", DM_DEPOSITS_REFUSED],
    ["parked", "PARKED", null],
  ] as const)("settles the bubble from the peer deposits: %s", async (outcome, status, reason) => {
    await send();
    await plan("dm.send");
    await settle("dm.send", outcome);
    expect(message()).toMatchObject({ client_status: status, client_failed_reason: reason });
  });

  it("a recipient whose mailbox was full at every attempt: the bubble says so by name", async () => {
    await send();
    await plan("dm.send");
    await settle("dm.send", "refused", "mailbox-full");
    // MUTATION: every refusal `DM_DEPOSITS_REFUSED` — "not delivered", with no reason, for a
    //   recipient that is only away.
    expect(message()).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: SEND_REFUSED.recipientMailboxFull,
    });
    // MUTATION: "offline a long time" — wrong for a present device whose door is full, and it
    //   tells the sender the recipient's presence.
    expect(messageFailureNote(SEND_REFUSED.recipientMailboxFull)).toMatch(
      /can't take more messages right now.*\(MSG-023\)$/,
    );
    expect(messageFailureNote(SEND_REFUSED.recipientMailboxFull)).not.toMatch(/offline/);
    expect(sendAgainOffered(SEND_REFUSED.recipientMailboxFull)).toBe(true);
  });

  it("orders an edit after the message, and settles it at its own position", async () => {
    await send();
    await plan("dm.send");
    await editMessage(
      {
        messageId: "m-1",
        newText: "edited",
        userId: ME,
        conversationType: "DIRECT",
        recipientUserId: PEER,
      },
      {
        db: f.db,
        directCrypto: own as never,
        messageRepo: repos().messageRepo,
        outbox: repos().outbox,
        now: () => new Date(NOW_MS),
      },
    );
    const out = await plan("dm.edit");
    expect(out.position).toBe(NOW_MS * POSITION_PER_MS + 1);
    expect(readDmEvent(out.event.body, 1).type).toBe("message.edited");
    await settle("dm.edit", "sent");
    const m = f.raw
      .prepare(`SELECT edit_state, server_seq, created_seq FROM messages WHERE message_id = 'm-1'`)
      .get() as { edit_state: string | null; server_seq: number; created_seq: number };
    expect(m).toEqual({
      edit_state: null,
      server_seq: NOW_MS * POSITION_PER_MS + 1,
      created_seq: NOW_MS * POSITION_PER_MS,
    });
  });

  it("sends a read position to the peer only while Ghost Trail is off, own devices always", async () => {
    await applyPeerMessage("m-9", NOW_MS * POSITION_PER_MS + 50);
    const r = repos();
    await markAsRead(
      { conversationId: DM, userId: ME },
      {
        db: f.db,
        messageRepo: r.messageRepo,
        participantRepo: r.participantRepo,
        outbox: r.outbox,
      },
    );
    expect(JSON.parse(row("dm.receipt").payload).read_through).toBe(NOW_MS * POSITION_PER_MS + 50);
    expect((await plan("dm.receipt")).peers).toEqual([PEER]);
    f.raw
      .prepare(
        `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, 1, 't', 't')
         ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = 1`,
      )
      .run(ME);
    const off = await plan("dm.receipt");
    // MUTATION: the gate reading anything but the own row's Ghost Trail (the
    // retired receipts column) — a read receipt leaks under Ghost Trail.
    expect(off.peers).toEqual([]);
    expect(off.ownCopy).toBe(true);
  });

  it("under Ghost Trail, still sends it to the peer of a DM excepted from it", async () => {
    await applyPeerMessage("m-9", NOW_MS * POSITION_PER_MS + 50);
    const r = repos();
    await markAsRead(
      { conversationId: DM, userId: ME },
      {
        db: f.db,
        messageRepo: r.messageRepo,
        participantRepo: r.participantRepo,
        outbox: r.outbox,
      },
    );
    // Ghost Trail on: read receipts follow it account-wide.
    f.raw
      .prepare(
        `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, 1, 't', 't')
         ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = 1`,
      )
      .run(ME);
    const exceptIn = (conversationId: string) =>
      f.raw
        .prepare(
          `INSERT INTO conversation_privacy_exceptions
             (conversation_id, user_id, ghost_trail_exempt, updated_at) VALUES (?, ?, 1, ?)`,
        )
        .run(conversationId, ME, new Date(NOW_MS).toISOString());
    // An exception of another conversation lifts nothing here.
    exceptIn("44444444-4444-4444-8444-444444444444");
    // MUTATION: any exception of the account read as this DM's — a receipt leaks under Ghost Trail.
    expect((await plan("dm.receipt")).peers).toEqual([]);
    exceptIn(DM);
    const excepted = await plan("dm.receipt");
    // MUTATION: the exception not read — the peer never sees "read" in a DM excepted from Ghost Trail.
    expect(excepted.peers).toEqual([PEER]);
    expect(excepted.ownCopy).toBe(true);
  });
});

// ── Receiving ──────────────────────────────────────────────────────────────

function appliers(): Map<DmContentEventType, DepositApplier> {
  const r = repos();
  const infra = {
    messageRepo: r.messageRepo,
    attachmentRepo: r.attachmentRepo,
    reactionRepo: r.reactionRepo,
    messagePinRepo: r.pinRepo,
    participantRepo: r.participantRepo,
    directCrypto: own,
  };
  return new Map(dmContentAppliers({ infra: () => infra as never, selfUserId: () => ME }));
}

async function deliver(
  type: DmContentEventType,
  body: Uint8Array,
  sender = PEER,
  depositedMin = DEPOSITED_MIN,
): Promise<void> {
  await f.db.runInTransaction(tx =>
    appliers()
      .get(type)!
      .apply(
        {
          type,
          eventId: "e".repeat(32),
          depositKind: 0x02,
          body: decodeDmEvent(body, 1),
          sender: { userId: sender, deviceId: "dev-1" },
          depositedMin,
          mailboxSeq: 1,
        },
        tx,
      ),
  );
}

const messageBody = (
  messageId: string,
  position: number,
  over: { sender?: string; purpose?: "message" | "edit"; text?: string; versionId?: string } = {},
) =>
  encodeDmMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: over.sender ?? PEER,
      conversationId: DM,
      messageId,
      versionId: over.versionId ?? "b".repeat(32),
      purpose: over.purpose ?? "message",
      sentAtMs: Math.floor(position / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: over.text ?? "hi there",
      position,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

async function applyPeerMessage(messageId: string, position: number): Promise<void> {
  await deliver("message.new", messageBody(messageId, position));
}

const dropped = (reason: string) =>
  warn.mock.calls.some(([name, fields]) => name === "dm.event_dropped" && fields.reason === reason);

describe("the mailbox writer owes what every writer of message rows owes", () => {
  it("writes the message at its author's position, holds [0, p], and moves the chat list", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await applyPeerMessage("m-2", p);
    expect(message("m-2")).toMatchObject({ created_seq: p, server_seq: p, client_status: "SENT" });
    expect(message("m-2")!.encrypted_content).toMatch(/^self:/);
    // MUTATION: the range claim dropped — the row is in no range and no window shows it.
    expect(ranges()).toEqual([{ from_seq: 0, to_seq: p }]);
    const conv = f.raw
      .prepare(`SELECT last_message_at FROM conversations WHERE conversation_id = ?`)
      .get(DM) as { last_message_at: string | null };
    expect(conv.last_message_at).not.toBeNull();
    // The clock now stands above it: this device's reply sorts after it.
    const clock = f.raw.prepare(`SELECT last_position FROM dm_clock`).get() as {
      last_position: number;
    };
    expect(clock.last_position).toBe(p);
  });

  it("lands nothing new for a version it already holds", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await applyPeerMessage("m-2", p);
    const before = message("m-2")!.encrypted_content;
    await deliver("message.new", messageBody("m-2", p, { text: "replayed" }));
    // MUTATION: the held-version guard dropped — a replay overwrites the opened copy.
    expect(message("m-2")!.encrypted_content).toBe(before);
  });

  it("applies the author's edit by version, and refuses the peer editing a message of mine", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await applyPeerMessage("m-2", p);
    await deliver(
      "message.edited",
      messageBody("m-2", p + 10, { purpose: "edit", text: "fixed", versionId: "c".repeat(32) }),
    );
    expect(message("m-2")).toMatchObject({
      server_seq: p + 10,
      created_seq: p,
      version_id: "c".repeat(32),
    });

    await send();
    await plan("dm.send");
    await deliver(
      "message.edited",
      messageBody("m-1", NOW_MS * POSITION_PER_MS + 20, {
        purpose: "edit",
        versionId: "d".repeat(32),
      }),
    );
    // MUTATION: the author rule not judged — the peer rewrites what I said.
    expect(message("m-1")!.version_id).toBe(VERSION);
    expect(dropped("DM_EVENT_NOT_PERMITTED")).toBe(true);
  });

  it("drops, by name and without throwing, what it must not write", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    // A body whose sender is not the certificate's.
    await deliver("message.new", messageBody("m-3", p, { sender: ME }));
    expect(message("m-3")).toBeUndefined();
    expect(dropped("DM_EVENT_NOT_PERMITTED")).toBe(true);
    // A position past what the deposit could have been sealed at.
    // MUTATION: no bound — one message from the future pins the chat below it.
    await deliver("message.new", messageBody("m-4", (NOW_MS + 3_600_000) * POSITION_PER_MS));
    expect(message("m-4")).toBeUndefined();
    expect(dropped("POSITION_AHEAD")).toBe(true);
    // A conversation this device does not hold.
    const stray = encodeDmReceipt({
      eventId: "e".repeat(32),
      conversationId: "44444444-4444-4444-8444-444444444444",
      readThrough: p,
    });
    await deliver("receipt", stray);
    expect(dropped("DM_UNKNOWN_CONVERSATION")).toBe(true);
    // Routed as one type, reading as another.
    await deliver("receipt", messageBody("m-5", p));
    expect(message("m-5")).toBeUndefined();
    expect(dropped("DM_EVENT_MALFORMED")).toBe(true);
  });

  it("stores nothing for a DM erased from this device, whatever its membership rows say", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at) VALUES (?, ?, 'deleted', 't')`,
      )
      .run(DM, ME);
    // MUTATION: the DIRECT term of isConversationClosed dropped — the accepted
    // participant row reopens a deleted DM and the message lands.
    await applyPeerMessage("m-6", NOW_MS * POSITION_PER_MS + 5);
    expect(message("m-6")).toBeUndefined();
    expect(dropped("conversation-erased")).toBe(true);
  });

  it("deletes the author's messages, and only those", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await applyPeerMessage("m-2", p);
    await send();
    await plan("dm.send");
    const del = (ids: string[], position: number) =>
      encodeDmDeleted({
        eventId: "f".repeat(32),
        conversationId: DM,
        messageIds: ids,
        deletedAt: "2026-10-28T10:01:00.000Z",
        position,
      });
    await deliver("message.deleted", del(["m-2", "m-1"], p + 100));
    // MUTATION: the author rule as "either party" — the peer deletes my message too.
    expect(message("m-1")!.deleted_at).toBeNull();
    expect(message("m-2")!.deleted_at).toBeNull();
    await deliver("message.deleted", del(["m-2"], p + 100));
    expect(message("m-2")!.deleted_at).toBe("2026-10-28T10:01:00.000Z");
  });

  it("keeps the newer reaction and pin by the author's clock, whatever order they land in", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await applyPeerMessage("m-2", p);
    const reaction = (emoji: string | null, setAt: number, eventId: string) =>
      encodeDmReactionSet({ eventId, conversationId: DM, messageId: "m-2", emoji, setAt });
    await deliver("reaction.set", reaction(null, p + 20, "1".repeat(32)));
    await deliver("reaction.set", reaction("👍", p + 10, "2".repeat(32)));
    const reactions = f.raw
      .prepare(`SELECT emoji, removed FROM message_reactions WHERE message_id = 'm-2'`)
      .all();
    // MUTATION: an unguarded upsert — the older add, landing late, undoes the removal.
    expect(reactions).toEqual([{ emoji: "", removed: 1 }]);

    const pin = (pinned: boolean, setAt: number, eventId: string) =>
      encodeDmPinSet({ eventId, conversationId: DM, messageId: "m-2", pinned, setAt });
    await deliver("pin.set", pin(true, p + 40, "3".repeat(32)));
    await deliver("pin.set", pin(false, p + 30, "4".repeat(32)));
    // MUTATION: the pin's clock not compared — a stale unpin removes a newer pin.
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM message_pins`).get()).toEqual({ n: 1 });
  });

  it("moves the sender's read cursor to the newest message at or below the position", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await send();
    await plan("dm.send");
    await applyPeerMessage("m-2", p + 50);
    const receipt = encodeDmReceipt({
      eventId: "5".repeat(32),
      conversationId: DM,
      readThrough: NOW_MS * POSITION_PER_MS,
    });
    await deliver("receipt", receipt);
    const cursor = f.raw
      .prepare(
        `SELECT last_read_message_id, last_read_seq FROM conversation_participants WHERE user_id = ?`,
      )
      .get(PEER);
    expect(cursor).toEqual({
      last_read_message_id: "m-1",
      last_read_seq: NOW_MS * POSITION_PER_MS,
    });
  });

  it("moves the position alone when it holds no message at or below it, and says so", async () => {
    const p = NOW_MS * POSITION_PER_MS + 5;
    await applyPeerMessage("m-2", p + 50);
    const info = jest.mocked(logger.info);
    info.mockClear();
    // Read through a position below every message this device holds.
    await deliver(
      "receipt",
      encodeDmReceipt({ eventId: "6".repeat(32), conversationId: DM, readThrough: p }),
    );
    const cursor = f.raw
      .prepare(
        `SELECT last_read_message_id, last_read_seq FROM conversation_participants WHERE user_id = ?`,
      )
      .get(PEER);
    // The position is the fact: the message it reads through may land after it (readThrough.ts).
    expect(cursor).toEqual({ last_read_message_id: null, last_read_seq: p });
    // MUTATION (a silent position-only advance): the read with no message leaves no line.
    expect(info.mock.calls.filter(([name]) => name === "receipt.position_only")).toEqual([
      ["receipt.position_only", { plane: "dm", moved: true, mailboxSeq: 1, senderUserId: PEER }],
    ]);
  });
});
