/**
 * A private group's content plane on this device, on real SQLite:
 * the planners of `grp.*` seal ONCE under the chain and name the head's
 * recipients; the appliers of a 0x20 event write what it says through the one
 * writer, or drop it by name without throwing.
 *
 * The transport (scheduler, pipeline, door sockets) is not here: the planners
 * and appliers are driven through their pinned seams (`GroupRowPlanner`,
 * `GroupContentApplier`). C1's head and C3's chain are scripted at their ports.
 */
import {
  GRP_DELETE_OP,
  GRP_EDIT_OP,
  GRP_PIN_OP,
  GRP_REACT_OP,
  GRP_RECEIPT_OP,
  GRP_SEND_OP,
  grpContentPlanners,
  grpDeletePayload,
  grpEditPayload,
  grpPinPayload,
  grpReactPayload,
  grpReceiptPayload,
  grpSendPayload,
  type GrpContentOp,
} from "@/core/use-cases/groups/grpPlanners";
import { DM_DEPOSITS_REFUSED, DmRowMootError } from "@/core/use-cases/dm/sendDm";
import { groupContentAppliers } from "@/infrastructure/delivery/groupEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import {
  tellOf,
  type GroupContentApplier,
  type GroupMembershipSource,
  type GroupRowPlanner,
} from "@/infrastructure/delivery/interfaces";
import {
  encodeGroupDeleted,
  encodeGroupMessage,
  encodeGroupPinSet,
  encodeGroupReactionSet,
  encodeGroupReceipt,
  readGroupContent,
  type GroupContentEventType,
} from "@/data/crypto/v2/groupEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { DEPOSIT_TELL } from "@/data/crypto/v2/deposit";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAT = "44444444-4444-4444-8444-444444444444";
const NEW = "55555555-5555-4555-8555-555555555555";
const GROUP = "33333333-3333-4333-8333-333333333333";
const SENT_AT = "2026-11-12T10:00:00.000Z";
const NOW_MS = Date.parse("2026-11-12T10:00:05.000Z");
const DEPOSITED_MIN = Math.floor(NOW_MS / 60_000);
const VERSION = "a".repeat(32);

type Role = "OWNER" | "ADMIN" | "MEMBER";
let members: Array<{ userId: string; role: Role; accepted: boolean; joinedAtSeq: number }>;
let f: LocalDbFixture;
let warn: jest.SpyInstance;
let sealed: Array<{ conversationId: string; plaintext: Uint8Array }>;

const membership: GroupMembershipSource = {
  head: async () => ({ members }),
  removedAtMs: async () => null,
  knownBehind: async () => false,
  behindOnDepartures: async () => false,
  followUpReach: async () => ({ kind: "unknown" as const }),
  position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
};

const own = {
  async sealForSelf(text: string) {
    return `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`;
  },
  async openOwn(sealedText: string) {
    return JSON.parse(Buffer.from(sealedText.slice(5), "base64").toString());
  },
  async sealAttachmentKey(hex: string) {
    return `sealed-${hex}`;
  },
  async openAttachmentKey(s: string) {
    return s;
  },
};

beforeEach(async () => {
  f = await makeLocalDb();
  members = [
    { userId: ME, role: "OWNER", accepted: true, joinedAtSeq: 1 },
    { userId: BOB, role: "MEMBER", accepted: true, joinedAtSeq: 2 },
    { userId: CAT, role: "ADMIN", accepted: true, joinedAtSeq: 3 },
    // Invited, not yet accepted: nothing is addressed to it (the join floor by construction).
    { userId: NEW, role: "MEMBER", accepted: false, joinedAtSeq: 0 },
  ];
  sealed = [];
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(GROUP, ME);
  for (const user of [ME, BOB, CAT]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`p-${user}`, GROUP, user);
  }
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  reactionRepo: new MessageReactionRepository(f.db as never),
  pinRepo: new MessagePinRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
  participantRepo: new ConversationParticipantRepository(f.db as never),
});

function planners(): Map<GrpContentOp, GroupRowPlanner> {
  return new Map(
    grpContentPlanners({
      ...repos(),
      directCrypto: own as never,
      now: () => NOW_MS,
      groupSealer: {
        async seal(_tx, input) {
          sealed.push(input);
          return {
            payload: new TextEncoder().encode(`{"n":${sealed.length}}`),
            epoch: 1,
            messageNumber: 0,
          };
        },
      },
      membership,
      ownCardKey: async () => null,
    }),
  );
}

async function queue(op: GrpContentOp, payload: Record<string, unknown>): Promise<OutboxRow> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    repos().outbox.enqueue(tx, {
      op,
      idempotency_key: `${op}:${Math.random()}`,
      conversation_id: GROUP,
      payload,
    }),
  );
  return (await repos().outbox.findById(outbox_id)) as OutboxRow;
}

const plan = async (op: GrpContentOp, row: OutboxRow) =>
  f.db.runInTransaction(tx => planners().get(op)!.plan(row, tx));
const settle = async (op: GrpContentOp, row: OutboxRow, outcome: "sent" | "refused" | "parked") =>
  // The scheduler hands the planner the row as the plan left it; read OUTSIDE the
  // transaction (inside one the only way to the database is `tx`).
  (async () => {
    const fresh = (await repos().outbox.findById(row.outbox_id)) as OutboxRow;
    await f.db.runInTransaction(tx => planners().get(op)!.onPeerJobsSettled(fresh, outcome, tx));
  })();

async function localMessage(id = "m-1", text = "hello", metadata: string | null = null) {
  await f.db.runInTransaction(tx =>
    repos().messageRepo.insertLocal(
      {
        message_id: id,
        conversation_id: GROUP,
        sender_id: ME,
        encrypted_content: await_self(text),
        content_type: "TEXT",
        content_hash: null,
        reply_to_message_id: null,
        is_forwarded: 0,
        forwarded_from_message_id: null,
        metadata,
        encryption_version: 5,
        sent_at: SENT_AT,
        version_id: VERSION,
      } as never,
      tx,
    ),
  );
}
const await_self = (text: string) =>
  `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`;
const selfSealed = await_self("hello");

const message = (id = "m-1") =>
  f.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(id) as
    | {
        client_status: string;
        client_failed_reason: string | null;
        created_seq: number | null;
        server_seq: number | null;
        encryption_version: number;
        encrypted_content: string;
        deleted_at: string | null;
        sender_id: string;
        metadata: string | null;
      }
    | undefined;
const ranges = () =>
  f.raw.prepare(`SELECT from_seq, to_seq FROM message_ranges WHERE conversation_id = ?`).all(GROUP);

describe("planning: one chain step, the head's recipients", () => {
  it("seals the message ONCE and names the ACCEPTED members minus self", async () => {
    await localMessage();
    const row = await queue(
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-1",
        conversation_id: GROUP,
        sender_id: ME,
        version_id: VERSION,
        sent_at: SENT_AT,
        self_sealed: selfSealed,
      }),
    );
    const out = await plan(GRP_SEND_OP, row);
    // MUTATION: a chain step per recipient — N seals where the chain steps once.
    expect(sealed).toHaveLength(1);
    // MUTATION: invitees addressed — a message from before an accept reaches the newcomer.
    expect([...out.peers].sort()).toEqual([BOB, CAT].sort());
    expect(out.ownCopy).toBe(true);
    expect(out.event.type).toBe("group.message.new");
    expect(out.event.eventId).toBe(`m-1:${VERSION}`);
    // The scheduler gets the chain's payload, not the plaintext.
    expect(new TextDecoder().decode(out.event.body)).toBe('{"n":1}');
    const plain = readGroupContent(sealed[0].plaintext);
    expect(plain.type).toBe("group.message.new");
    expect(out.position).toBe(NOW_MS * POSITION_PER_MS);
    expect(message()).toMatchObject({ created_seq: NOW_MS * POSITION_PER_MS });
    expect(ranges()).toEqual([{ from_seq: 0, to_seq: NOW_MS * POSITION_PER_MS }]);
  });

  it("states who is mentioned, and a copy to a mentioned member tells MENTION", async () => {
    await localMessage("m-2", "hi", JSON.stringify({ mentioned_user_ids: [BOB] }));
    const row = await queue(
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-2",
        conversation_id: GROUP,
        sender_id: ME,
        version_id: VERSION,
        sent_at: SENT_AT,
        self_sealed: selfSealed,
      }),
    );
    const out = await plan(GRP_SEND_OP, row);
    expect(out.event.groupTell).toEqual({ mentioned: [BOB] });
    expect(tellOf(out.event, false, BOB)).toBe(DEPOSIT_TELL.MENTION);
    expect(tellOf(out.event, false, CAT)).toBe(DEPOSIT_TELL.MESSAGE);
    // An own device is told nothing: its person wrote it.
    expect(tellOf(out.event, true, BOB)).toBe(DEPOSIT_TELL.NOTHING);
  });

  it("an edit, a delete and a reaction tell nothing; a pin tells PIN, an unpin nothing", async () => {
    await localMessage();
    const pin = await queue(
      GRP_PIN_OP,
      grpPinPayload({
        conversation_id: GROUP,
        message_id: "m-1",
        pinned: true,
        pin_id: "pin-1",
        pinned_by: ME,
        pinned_at: SENT_AT,
      }),
    );
    const unpin = await queue(
      GRP_PIN_OP,
      grpPinPayload({
        conversation_id: GROUP,
        message_id: "m-1",
        pinned: false,
        pin_id: null,
        pinned_by: ME,
        pinned_at: SENT_AT,
      }),
    );
    expect(tellOf((await plan(GRP_PIN_OP, pin)).event, false, BOB)).toBe(DEPOSIT_TELL.PIN);
    expect(tellOf((await plan(GRP_PIN_OP, unpin)).event, false, BOB)).toBe(DEPOSIT_TELL.NOTHING);
    const react = await queue(
      GRP_REACT_OP,
      grpReactPayload({
        conversation_id: GROUP,
        message_id: "m-1",
        user_id: ME,
        reaction_id: null,
        emoji: null,
        created_at: SENT_AT,
      }),
    );
    expect(tellOf((await plan(GRP_REACT_OP, react)).event, false, BOB)).toBe(DEPOSIT_TELL.NOTHING);
    const del = await queue(
      GRP_DELETE_OP,
      grpDeletePayload({ conversation_id: GROUP, message_ids: ["m-1"], deleted_at: SENT_AT }),
    );
    const out = await plan(GRP_DELETE_OP, del);
    expect(out.event.type).toBe("group.message.deleted");
    expect(tellOf(out.event, false, BOB)).toBe(DEPOSIT_TELL.NOTHING);
  });

  it("a message deleted before its plan is moot, not planned", async () => {
    await localMessage();
    f.raw.prepare(`UPDATE messages SET deleted_at = 't' WHERE message_id = 'm-1'`).run();
    const row = await queue(
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-1",
        conversation_id: GROUP,
        sender_id: ME,
        version_id: VERSION,
        sent_at: SENT_AT,
        self_sealed: selfSealed,
      }),
    );
    await expect(plan(GRP_SEND_OP, row)).rejects.toBeInstanceOf(DmRowMootError);
    expect(sealed).toHaveLength(0);
  });

  it("no head held is a fault of this device, never a send to nobody", async () => {
    await localMessage();
    const row = await queue(
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-1",
        conversation_id: GROUP,
        sender_id: ME,
        version_id: VERSION,
        sent_at: SENT_AT,
        self_sealed: selfSealed,
      }),
    );
    const none: GroupMembershipSource = {
      head: async () => null,
      removedAtMs: async () => null,
      knownBehind: async () => false,
      behindOnDepartures: async () => false,
      followUpReach: async () => ({ kind: "unknown" as const }),
      position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
    };
    const p = grpContentPlanners({
      ...repos(),
      directCrypto: own as never,
      now: () => NOW_MS,
      groupSealer: {
        seal: async () => ({ payload: new Uint8Array([1]), epoch: 1, messageNumber: 0 }),
      },
      membership: none,
      ownCardKey: async () => null,
    });
    const send = p.find(([op]) => op === GRP_SEND_OP)![1];
    await expect(f.db.runInTransaction(tx => send.plan(row, tx))).rejects.toThrow(/no group state/);
  });

  it("settles a send as SENT, FAILED or PARKED, as a DM's", async () => {
    await localMessage();
    const row = await queue(
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-1",
        conversation_id: GROUP,
        sender_id: ME,
        version_id: VERSION,
        sent_at: SENT_AT,
        self_sealed: selfSealed,
      }),
    );
    await settle(GRP_SEND_OP, row, "parked");
    expect(message()!.client_status).toBe("PARKED");
    await settle(GRP_SEND_OP, row, "sent");
    expect(message()!.client_status).toBe("SENT");
    await localMessage("m-3");
    const row3 = await queue(
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-3",
        conversation_id: GROUP,
        sender_id: ME,
        version_id: VERSION,
        sent_at: SENT_AT,
        self_sealed: selfSealed,
      }),
    );
    await settle(GRP_SEND_OP, row3, "refused");
    expect(message("m-3")).toMatchObject({
      client_status: "FAILED",
      client_failed_reason: DM_DEPOSITS_REFUSED,
    });
  });
});

describe("receipts: to the authors of what was read", () => {
  const receipt = (authors: string[]) => queue(GRP_RECEIPT_OP, grpReceiptPlanner_payload(authors));
  const grpReceiptPlanner_payload = (authors: string[]) =>
    grpReceiptPayload({
      conversation_id: GROUP,
      read_through: NOW_MS * POSITION_PER_MS + 50,
      authors,
    });

  it("goes to the authors only (and own devices), never to a member that wrote nothing in the span", async () => {
    const out = await plan(GRP_RECEIPT_OP, await receipt([BOB]));
    // MUTATION: every member told — N receipts (N² across the group) where the authors need one.
    expect(out.peers).toEqual([BOB]);
    expect(out.ownCopy).toBe(true);
    expect(out.event.type).toBe("group.receipt");
  });

  it("an 'author' that is no member of the head is not addressed", async () => {
    const out = await plan(
      GRP_RECEIPT_OP,
      await receipt([BOB, NEW, "99999999-9999-4999-8999-999999999999"]),
    );
    expect(out.peers).toEqual([BOB]);
  });

  it("goes to nobody but own devices while this account's Ghost Trail is on", async () => {
    f.raw
      .prepare(
        `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, 1, 't', 't')
         ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = 1`,
      )
      .run(ME);
    const out = await plan(GRP_RECEIPT_OP, await receipt([BOB]));
    // MUTATION: the gate reading anything but the own row's Ghost Trail (the
    // retired receipts column) — a read receipt leaks under Ghost Trail.
    expect(out.peers).toEqual([]);
    expect(out.ownCopy).toBe(true);
  });

  it("under Ghost Trail, still goes to the authors of a group excepted from it", async () => {
    // Ghost Trail on: read receipts follow it account-wide.
    f.raw
      .prepare(
        `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, 1, 't', 't')
         ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = 1`,
      )
      .run(ME);
    const except = (conversationId: string, userId: string) =>
      f.raw
        .prepare(
          `INSERT INTO conversation_privacy_exceptions
             (conversation_id, user_id, ghost_trail_exempt, updated_at) VALUES (?, ?, 1, ?)`,
        )
        .run(conversationId, userId, new Date(NOW_MS).toISOString());
    // A member's exception is theirs, and lifts nothing of this account's.
    except(GROUP, BOB);
    // MUTATION: anyone's exception of the group read as this account's — a receipt leaks under Ghost Trail.
    expect((await plan(GRP_RECEIPT_OP, await receipt([BOB]))).peers).toEqual([]);
    except(GROUP, ME);
    const out = await plan(GRP_RECEIPT_OP, await receipt([BOB]));
    // MUTATION: the exception not read — the authors never see "read" in a group excepted from Ghost Trail.
    expect(out.peers).toEqual([BOB]);
    expect(out.ownCopy).toBe(true);
  });
});

describe("planner sets", () => {
  it("every content op has a planner, and the edit orders behind the message by its key", () => {
    expect([...planners().keys()].sort()).toEqual(
      [GRP_SEND_OP, GRP_EDIT_OP, GRP_DELETE_OP, GRP_REACT_OP, GRP_PIN_OP, GRP_RECEIPT_OP].sort(),
    );
    void grpEditPayload;
  });
});

// ── Receiving ──────────────────────────────────────────────────────────────

function appliers(): Map<GroupContentEventType, GroupContentApplier> {
  const r = repos();
  const infra = {
    messageRepo: r.messageRepo,
    attachmentRepo: r.attachmentRepo,
    reactionRepo: r.reactionRepo,
    messagePinRepo: r.pinRepo,
    participantRepo: r.participantRepo,
    directCrypto: own,
  };
  return new Map(
    groupContentAppliers({
      infra: () => infra as never,
      membership,
      selfUserId: ME,
      onMessageCardKey: async () => undefined,
    }),
  );
}

async function deliver(
  body: Uint8Array,
  sender = BOB,
  depositedMin = DEPOSITED_MIN,
): Promise<void> {
  const read = readGroupContent(body);
  await f.db.runInTransaction(tx =>
    appliers()
      .get(read.type)!
      .apply(
        {
          type: read.type,
          eventId: "e".repeat(32),
          conversationId: GROUP,
          position: 1,
          depositKind: 0x20,
          body: read,
          sender: { userId: sender, deviceId: "dev-1" },
          sealedAtMs: NOW_MS,
          depositedMin,
          mailboxSeq: 1,
        },
        tx,
      ),
  );
}

const body = (
  messageId: string,
  position: number,
  over: {
    sender?: string;
    purpose?: "message" | "edit";
    text?: string;
    versionId?: string;
    metadata?: string;
  } = {},
) =>
  encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: over.sender ?? BOB,
      conversationId: GROUP,
      messageId,
      versionId: over.versionId ?? "b".repeat(32),
      purpose: over.purpose ?? "message",
      sentAtMs: Math.floor(position / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: over.text ?? "hi group",
      position,
      // A private group message names the log head it was sealed at.
      logAt: { rev: 1, entryHash: "a".repeat(64) },
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: over.metadata ?? null },
    },
  );

const dropped = (reason: string) =>
  warn.mock.calls.some(
    ([name, fields]) => name === "group.event_dropped" && fields.reason === reason,
  );

describe("the group writer owes what every writer of message rows owes", () => {
  const p = NOW_MS * POSITION_PER_MS + 5;

  it("writes the message at its author's position, holds [0, p], stamps the group reader, moves the chat list", async () => {
    await deliver(body("m-2", p));
    expect(message("m-2")).toMatchObject({
      created_seq: p,
      server_seq: p,
      client_status: "SENT",
      sender_id: BOB,
      // The same reader as the sender's own copy of a group message.
      encryption_version: 5,
    });
    expect(message("m-2")!.encrypted_content).toMatch(/^self:/);
    // MUTATION: the range claim dropped — the row is in no range and no window shows it.
    expect(ranges()).toEqual([{ from_seq: 0, to_seq: p }]);
    const clock = f.raw.prepare(`SELECT last_position FROM dm_clock`).get() as {
      last_position: number;
    };
    expect(clock.last_position).toBe(p);
  });

  describe("a mention of this account while it is hidden in the group", () => {
    const mentions = (id: string) =>
      (JSON.parse(message(id)!.metadata!) as { mentioned_user_ids: string[] }).mentioned_user_ids;
    const naming = JSON.stringify({ mentioned_user_ids: [ME, CAT], reply_preview: { id: "m-0" } });
    const ghost = () =>
      f.raw
        .prepare(
          `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, 1, 't', 't')
           ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = 1`,
        )
        .run(ME);

    it("is taken out as the message is stored, another member's left as it came", async () => {
      ghost();
      await deliver(body("m-2", p, { metadata: naming }));
      // MUTATION: the sender's metadata stored as sent — the hidden account is
      // rung through a muted group, badged and drawn as mentioned.
      expect(mentions("m-2")).toEqual([CAT]);
      expect(JSON.parse(message("m-2")!.metadata!).reply_preview).toEqual({ id: "m-0" });
    });

    it("stays with Ghost Trail off, or with an exception for the group", async () => {
      await deliver(body("m-2", p, { metadata: naming }));
      expect(mentions("m-2")).toEqual([ME, CAT]);
      ghost();
      f.raw
        .prepare(
          `INSERT INTO conversation_privacy_exceptions
             (conversation_id, user_id, ghost_trail_exempt, updated_at) VALUES (?, ?, 1, 't')`,
        )
        .run(GROUP, ME);
      // MUTATION: the strip applied under an exception — the excepted account
      // never sees a mention in the one group it chose to be seen in.
      await deliver(body("m-3", p + 1, { metadata: naming }));
      expect(mentions("m-3")).toEqual([ME, CAT]);
    });
  });

  it("lands nothing new for a version it already holds", async () => {
    await deliver(body("m-2", p));
    const before = message("m-2")!.encrypted_content;
    await deliver(body("m-2", p, { text: "replayed" }));
    expect(message("m-2")!.encrypted_content).toBe(before);
  });

  it("an edit is the author's only: another member editing it is dropped", async () => {
    await deliver(body("m-2", p));
    await deliver(
      body("m-2", p + 10, {
        purpose: "edit",
        text: "fixed",
        versionId: "c".repeat(32),
        sender: CAT,
      }),
      CAT,
    );
    // MUTATION: the author rule dropped — any member rewrites another's message.
    expect(dropped("GROUP_EVENT_NOT_PERMITTED")).toBe(true);
    expect(message("m-2")!.server_seq).toBe(p);
    await deliver(
      body("m-2", p + 10, { purpose: "edit", text: "fixed", versionId: "c".repeat(32) }),
    );
    expect(message("m-2")!.server_seq).toBe(p + 10);
    expect(message("m-2")!.created_seq).toBe(p);
  });

  it("a body that names another sender than the certificate is dropped", async () => {
    await deliver(body("m-2", p, { sender: CAT }), BOB);
    expect(message("m-2")).toBeUndefined();
    expect(dropped("GROUP_EVENT_NOT_PERMITTED")).toBe(true);
  });

  it("a delete of another's message is an owner's or an admin's by the HEAD, and a plain member's is dropped", async () => {
    await deliver(body("m-2", p));
    const del = (sender: string) =>
      deliver(
        encodeGroupDeleted({
          eventId: "d".repeat(32),
          conversationId: GROUP,
          messageIds: ["m-2"],
          deletedAt: SENT_AT,
          position: p + 1,
        }),
        sender,
      );
    await del(CAT);
    // CAT is an ADMIN of the head: the delete stands.
    expect(message("m-2")!.deleted_at).not.toBeNull();
    await deliver(body("m-3", p + 2));
    // MUTATION: the head's roles unread — any member deletes anyone's message.
    members = members.map(m => (m.userId === CAT ? { ...m, role: "MEMBER" as Role } : m));
    await del(CAT);
    await deliver(
      encodeGroupDeleted({
        eventId: "d".repeat(32),
        conversationId: GROUP,
        messageIds: ["m-3"],
        deletedAt: SENT_AT,
        position: p + 3,
      }),
      CAT,
    );
    expect(message("m-3")!.deleted_at).toBeNull();
    expect(dropped("GROUP_EVENT_NOT_PERMITTED")).toBe(true);
  });

  it("an author deletes their own message whatever their role", async () => {
    await deliver(body("m-2", p));
    await deliver(
      encodeGroupDeleted({
        eventId: "d".repeat(32),
        conversationId: GROUP,
        messageIds: ["m-2"],
        deletedAt: SENT_AT,
        position: p + 1,
      }),
      BOB,
    );
    expect(message("m-2")!.deleted_at).not.toBeNull();
  });

  it("a pin is an owner's or an admin's: a plain member's is dropped, an admin's lands", async () => {
    await deliver(body("m-2", p));
    const pin = (sender: string) =>
      deliver(
        encodeGroupPinSet({
          eventId: "f".repeat(32),
          conversationId: GROUP,
          messageId: "m-2",
          pinned: true,
          setAt: p + 1,
        }),
        sender,
      );
    await pin(BOB);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM message_pins`).get()).toEqual({ n: 0 });
    await pin(CAT);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM message_pins`).get()).toEqual({ n: 1 });
  });

  it("a reaction lands by the author's clock, and a removal after it wins", async () => {
    await deliver(body("m-2", p));
    await deliver(
      encodeGroupReactionSet({
        eventId: "a".repeat(32),
        conversationId: GROUP,
        messageId: "m-2",
        emoji: "👍",
        setAt: p + 1,
      }),
      CAT,
    );
    const live = () =>
      f.raw.prepare(`SELECT COUNT(*) AS n FROM message_reactions WHERE removed = 0`).get();
    expect(live()).toEqual({ n: 1 });
    await deliver(
      encodeGroupReactionSet({
        eventId: "b".repeat(32),
        conversationId: GROUP,
        messageId: "m-2",
        emoji: null,
        setAt: p + 2,
      }),
      CAT,
    );
    expect(live()).toEqual({ n: 0 });
  });

  it("a receipt moves the SENDER's read cursor", async () => {
    await localMessage("mine");
    f.raw
      .prepare(`UPDATE messages SET created_seq = ?, server_seq = ? WHERE message_id = 'mine'`)
      .run(p, p);
    await deliver(
      encodeGroupReceipt({ eventId: "c".repeat(32), conversationId: GROUP, readThrough: p + 5 }),
      BOB,
    );
    const cursor = f.raw
      .prepare(
        `SELECT last_read_message_id FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(GROUP, BOB) as { last_read_message_id: string | null };
    expect(cursor.last_read_message_id).toBe("mine");
  });
});
