/**
 * Every message and every edit of a PRIVATE group carries its sender's card key,
 * and the member that stores the message stores the key with it.
 *
 * Real SQLite (the local schema), the real planners and appliers of `grp.*`, the
 * real `ProfileDistribution` and key repository, the real after-commit port. The
 * chain's seal is a recorder: what is read here is the plaintext the planner
 * handed it, opened with the reader every receiver uses (`readGroupContent`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  encodeGroupMessage,
  readGroupContent,
  type GroupContentEventType,
} from "@/data/crypto/v2/groupEvent";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { Tx } from "@/infrastructure/db";
import { makeAfterCommit } from "@/infrastructure/delivery/deliveryPorts";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { groupContentAppliers } from "@/infrastructure/delivery/groupEventApplier";
import type {
  GroupContentApplier,
  GroupMembershipSource,
  GroupRowPlanner,
} from "@/infrastructure/delivery/interfaces";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { KEYRING_PUBLISH_OP } from "@/infrastructure/profile/ProfileKeyring";
import type { OutboxRow } from "@/infrastructure/sync/types";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { cardKeyOf, fakeSealer, fullKeyOf, makeOwner } from "../helpers/profileFixture";

const GROUP = "group-private-1";
const SENT_AT = "2026-11-12T10:00:00.000Z";
const NOW_MS = Date.parse("2026-11-12T10:00:05.000Z");
const VERSION = "a".repeat(32);
const bob = makeOwner("bob", 11);
const cat = makeOwner("cat", 12);
const dan = makeOwner("dan", 13);

let h: Harness;
let lifetime: InfraLifetime;
let sealed: Array<{ conversationId: string; plaintext: Uint8Array }>;
let warn: jest.SpyInstance;
let step: jest.SpyInstance;
/** What `ProfileDistribution.receiveMessageCardKey` answered, per message stored. */
let handed: Array<{ owner: string; stored: boolean }>;
let storeMessageCardKey: (
  senderUserId: string,
  key: { epoch: number; key: Uint8Array },
  tx: Tx,
) => Promise<void>;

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
const selfSealed = `self:${Buffer.from(JSON.stringify({ text: "hello" })).toString("base64")}`;

const membership: GroupMembershipSource = {
  head: async () => ({
    members: [SELF, bob.userId, cat.userId, dan.userId].map((userId, i) => ({
      userId,
      role: i === 0 ? ("OWNER" as const) : ("MEMBER" as const),
      accepted: true,
      joinedAtSeq: i + 1,
    })),
  }),
  removedAtMs: async () => null,
  knownBehind: async () => false,
  behindOnDepartures: async () => false,
  // Every member was sent the original here: an edit reaches them all.
  followUpReach: async () => ({
    kind: "reach" as const,
    users: new Set([bob.userId, cat.userId, dan.userId]),
  }),
  position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
};

beforeEach(async () => {
  for (const m of ["log", "info", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  h = await makeHarness();
  lifetime = new InfraLifetime();
  sealed = [];
  handed = [];
  conversation(h, GROUP, "GROUP", SELF);
  for (const user of [SELF, bob.userId, cat.userId, dan.userId]) member(h, GROUP, user);
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  step = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  // The port as the composition root builds it: the key stored in the message's
  // transaction, its author's profile asked for after the commit, only on a store.
  const afterCommit = makeAfterCommit(h.db.emitter, lifetime);
  storeMessageCardKey = async (senderUserId, key, tx) => {
    const outcome = await h.dist.receiveMessageCardKey(senderUserId, key, tx);
    handed.push({ owner: senderUserId, stored: outcome.stored });
    if (!outcome.stored) return;
    afterCommit.afterCommit(tx, async () => outcome.after(), "profile.message_card_key");
  };
});
afterEach(async () => {
  jest.restoreAllMocks();
  await lifetime.idle();
  await h.db.close();
});

/** Everything the commit's emits started, run to its end. */
async function afterCommits(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
  await lifetime.idle();
}

const repos = () => ({
  messageRepo: new MessageRepository(h.db as never),
  reactionRepo: new MessageReactionRepository(h.db as never),
  pinRepo: new MessagePinRepository(h.db as never),
  outbox: h.outbox,
  attachmentRepo: new AttachmentRepository(h.db as never),
  participantRepo: new ConversationParticipantRepository(h.db as never),
});

// ── Sending ────────────────────────────────────────────────────────────────

function planners(): Map<GrpContentOp, GroupRowPlanner> {
  return new Map(
    grpContentPlanners({
      ...repos(),
      directCrypto: own as never,
      now: () => NOW_MS,
      groupSealer: {
        async seal(_tx, input) {
          sealed.push(input);
          return { payload: new Uint8Array([1]), epoch: 1, messageNumber: 0 };
        },
      },
      membership,
      // As the composition root wires it.
      ownCardKey: tx => h.dist.ownCardKey(tx),
    }),
  );
}

async function queue(op: GrpContentOp, payload: Record<string, unknown>): Promise<OutboxRow> {
  const { outbox_id } = await h.db.runInTransaction(tx =>
    h.outbox.enqueue(tx, {
      op,
      idempotency_key: `${op}:${Math.random()}`,
      conversation_id: GROUP,
      payload,
    }),
  );
  return (await h.outbox.findById(outbox_id)) as OutboxRow;
}
const plan = (op: GrpContentOp, row: OutboxRow) =>
  h.db.runInTransaction(tx => planners().get(op)!.plan(row, tx));

async function localMessage(id = "m-1"): Promise<void> {
  await h.db.runInTransaction(tx =>
    repos().messageRepo.insertLocal(
      {
        message_id: id,
        conversation_id: GROUP,
        sender_id: SELF,
        encrypted_content: selfSealed,
        content_type: "TEXT",
        content_hash: null,
        reply_to_message_id: null,
        is_forwarded: 0,
        forwarded_from_message_id: null,
        metadata: null,
        encryption_version: 5,
        sent_at: SENT_AT,
        version_id: VERSION,
      } as never,
      tx,
    ),
  );
}

const sendRow = (id = "m-1") =>
  queue(
    GRP_SEND_OP,
    grpSendPayload({
      message_id: id,
      conversation_id: GROUP,
      sender_id: SELF,
      version_id: VERSION,
      sent_at: SENT_AT,
      self_sealed: selfSealed,
    }),
  );
const editRow = (id = "m-1") =>
  queue(
    GRP_EDIT_OP,
    grpEditPayload({
      message_id: id,
      conversation_id: GROUP,
      sender_id: SELF,
      version_id: "e".repeat(32),
      edited_at: SENT_AT,
      self_sealed: selfSealed,
    }),
  );

/** The body the planner handed the chain for the last plan, as a receiver reads it. */
function lastBody() {
  const read = readGroupContent(sealed[sealed.length - 1].plaintext);
  if (read.type !== "group.message.new" && read.type !== "group.message.edited") {
    throw new Error(`the last plan sealed a ${read.type}`);
  }
  return read.bound.body;
}
const bytes = (b: Uint8Array | undefined) => (b ? Array.from(b) : null);

describe("sending in a private group", () => {
  it("a message carries the sender's CARD key of its current epoch: not the full key, not the root", async () => {
    const root = await h.giveRoot(4);
    await localMessage();
    await plan(GRP_SEND_OP, await sendRow());
    const carried = lastBody().profileKey;
    // MUTATION: left out of the plan — the body has no key.
    expect(carried?.epoch).toBe(4);
    expect(bytes(carried?.key)).toEqual(bytes(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 4)));
    // MUTATION: derived at the full tier — every member of the group, a blocked
    // co-member included, holds this account's full profile.
    expect(bytes(carried?.key)).not.toEqual(
      bytes(deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 4)),
    );
    expect(bytes(carried?.key)).not.toEqual(bytes(root));
    // The root was read through the plan's own transaction, never beside it.
    expect(h.dbCallsInsideTx).toEqual([]);
  });

  it("an edit carries it too, at the epoch the account is at when it edits", async () => {
    await h.giveRoot(4);
    await localMessage();
    await plan(GRP_SEND_OP, await sendRow());
    // The profile key rotated between the message and its edit.
    const rotated = await h.giveRoot(5);
    await plan(GRP_EDIT_OP, await editRow());
    expect(readGroupContent(sealed[1].plaintext).type).toBe("group.message.edited");
    expect(lastBody().profileKey?.epoch).toBe(5);
    expect(bytes(lastBody().profileKey?.key)).toEqual(
      bytes(deriveProfileKey(rotated, PROFILE_TIER_CARD, SELF, 5)),
    );
  });

  it("a device that holds no profile root sends the message without one", async () => {
    await localMessage();
    await plan(GRP_SEND_OP, await sendRow());
    expect(lastBody().text).toBe("hello");
    expect("profileKey" in lastBody()).toBe(false);
  });

  it("under Ghost Trail the message still carries it, and nothing on the way asks the flag", async () => {
    const root = await h.giveRoot(2);
    h.incognito.value = true;
    await localMessage();
    await plan(GRP_SEND_OP, await sendRow());
    // MUTATION: withheld while Ghost Trail is on — a Ghost Trail member's messages
    // stay nameless for every reader its devices never granted.
    expect(bytes(lastBody().profileKey?.key)).toEqual(
      bytes(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 2)),
    );
    expect(h.incognitoReads).toEqual([]);
  });

  it("a delete, a reaction, a pin and a receipt carry none: reading and reacting hand over nothing", async () => {
    const root = await h.giveRoot(2);
    await localMessage();
    const rows: Array<[GrpContentOp, OutboxRow]> = [
      [
        GRP_REACT_OP,
        await queue(
          GRP_REACT_OP,
          grpReactPayload({
            conversation_id: GROUP,
            message_id: "m-1",
            user_id: SELF,
            reaction_id: "r-1",
            emoji: "+",
            created_at: SENT_AT,
          }),
        ),
      ],
      [
        GRP_PIN_OP,
        await queue(
          GRP_PIN_OP,
          grpPinPayload({
            conversation_id: GROUP,
            message_id: "m-1",
            pinned: true,
            pin_id: "pin-1",
            pinned_by: SELF,
            pinned_at: SENT_AT,
          }),
        ),
      ],
      [
        GRP_RECEIPT_OP,
        await queue(
          GRP_RECEIPT_OP,
          grpReceiptPayload({
            conversation_id: GROUP,
            read_through: NOW_MS * POSITION_PER_MS + 50,
            authors: [bob.userId],
          }),
        ),
      ],
      [
        GRP_DELETE_OP,
        await queue(
          GRP_DELETE_OP,
          grpDeletePayload({ conversation_id: GROUP, message_ids: ["m-1"], deleted_at: SENT_AT }),
        ),
      ],
    ];
    for (const [op, row] of rows) await plan(op, row);
    expect(sealed).toHaveLength(4);
    const card = Buffer.from(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 2));
    for (const s of sealed) {
      const read = readGroupContent(s.plaintext);
      expect(read.type).not.toMatch(/group\.message\.(new|edited)/);
      // MUTATION: the key added to a receipt or a reaction — the plaintext holds it.
      expect(Buffer.from(s.plaintext).includes(card)).toBe(false);
      expect(Buffer.from(s.plaintext).includes(Buffer.from(card.toString("base64")))).toBe(false);
      expect(Buffer.from(s.plaintext).toString("latin1")).not.toContain("profile_key");
    }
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
      selfUserId: SELF,
      onMessageCardKey: (senderUserId, key, tx) => storeMessageCardKey(senderUserId, key, tx),
    }),
  );
}

/** A message as `author` seals it, carrying `key` (absent: none). */
function messageOf(
  author: string,
  messageId: string,
  position: number,
  key: { epoch: number; key: Uint8Array } | null,
  over: {
    purpose?: "message" | "edit";
    versionId?: string;
    namedSender?: string;
    rev?: number;
  } = {},
): Uint8Array {
  return encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: over.namedSender ?? author,
      conversationId: GROUP,
      messageId,
      versionId: over.versionId ?? "b".repeat(32),
      purpose: over.purpose ?? "message",
      sentAtMs: Math.floor(position / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: `words of ${messageId}`,
      position,
      logAt: { rev: over.rev ?? 1, entryHash: "a".repeat(64) },
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
      ...(key ? { profileKey: key } : {}),
    },
  );
}

/** Apply a sealed event as the deposit pipeline does: `sender` is who the certificate proved. */
async function deliver(body: Uint8Array, sender: string): Promise<void> {
  const read = readGroupContent(body);
  await h.db.runInTransaction(tx =>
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
          depositedMin: Math.floor(NOW_MS / 60_000),
          mailboxSeq: 1,
        },
        tx,
      ),
  );
}

const P = NOW_MS * POSITION_PER_MS;
const stored = (id: string) =>
  h.db.raw.prepare(`SELECT sender_id FROM messages WHERE message_id = ?`).get(id) as
    { sender_id: string } | undefined;
const heldCard = (owner: string) => h.keys.getInboundFresh(owner, PROFILE_TIER_CARD);
const heldFull = (owner: string) => h.keys.getInboundFresh(owner, PROFILE_TIER_FULL);
const keyringRows = () =>
  (
    h.db.raw.prepare(`SELECT COUNT(*) AS c FROM outbox WHERE op = ?`).get(KEYRING_PUBLISH_OP) as {
      c: number;
    }
  ).c;
const dropped = (reason: string) =>
  warn.mock.calls.some(
    ([name, fields]) => name === "group.event_dropped" && fields.reason === reason,
  );

describe("receiving in a private group", () => {
  beforeEach(async () => {
    await h.giveRoot(1);
  });

  it("stores the key as the CARD key of the sender the certificate proved, and asks for the profile after the commit", async () => {
    await deliver(
      messageOf(bob.userId, "m-2", P + 1, { epoch: 3, key: cardKeyOf(bob, 3) }),
      bob.userId,
    );
    expect(stored("m-2")?.sender_id).toBe(bob.userId);
    const held = await heldCard(bob.userId);
    // MUTATION: not handed over by the applier — nothing is held.
    expect(held?.epoch).toBe(3);
    expect(bytes(held?.key)).toEqual(bytes(cardKeyOf(bob, 3)));
    // The card tier and nothing above it.
    expect(await heldFull(bob.userId)).toBeNull();
    // The keyring carries it to this account's other devices: queued once.
    expect(keyringRows()).toBe(1);
    await afterCommits();
    expect(h.profileReads).toEqual([{ ids: [bob.userId], reason: "grant-stored" }]);
  });

  it("an edit that is stored hands over its key as the message does", async () => {
    await deliver(messageOf(bob.userId, "m-2", P + 1, null), bob.userId);
    expect(await heldCard(bob.userId)).toBeNull();
    await deliver(
      messageOf(
        bob.userId,
        "m-2",
        P + 9,
        { epoch: 2, key: cardKeyOf(bob, 2) },
        { purpose: "edit", versionId: "c".repeat(32) },
      ),
      bob.userId,
    );
    expect((await heldCard(bob.userId))?.epoch).toBe(2);
  });

  it("a held FULL key of that sender is neither read, lowered nor replaced", async () => {
    await h.db.runInTransaction(tx =>
      h.keys.storeInbound(
        { ownerUserId: bob.userId, tier: PROFILE_TIER_FULL, epoch: 2, key: fullKeyOf(bob, 2) },
        "t",
        tx,
      ),
    );
    await deliver(
      messageOf(bob.userId, "m-2", P + 1, { epoch: 5, key: cardKeyOf(bob, 5) }),
      bob.userId,
    );
    // MUTATION: a tier read from the message, or the full row written — the key a
    // grant gave is replaced by whatever a member put in a message.
    const full = await heldFull(bob.userId);
    expect(full?.epoch).toBe(2);
    expect(bytes(full?.key)).toEqual(bytes(fullKeyOf(bob, 2)));
    expect((await heldCard(bob.userId))?.epoch).toBe(5);
  });

  it("a message that names another account than its certificate is dropped, and plants a key for nobody", async () => {
    // Bob's deposit, a body that says Cat wrote it and carries a key "of Cat".
    await deliver(
      messageOf(
        bob.userId,
        "m-2",
        P + 1,
        { epoch: 9, key: new Uint8Array(32).fill(66) },
        { namedSender: cat.userId },
      ),
      bob.userId,
    );
    expect(dropped("GROUP_EVENT_NOT_PERMITTED")).toBe(true);
    expect(stored("m-2")).toBeUndefined();
    // MUTATION: the key handed over before the sender is compared, or as the body's
    // sender — a member plants a card key for any account it names.
    expect(await heldCard(cat.userId)).toBeNull();
    expect(await heldCard(bob.userId)).toBeNull();
    expect(handed).toEqual([]);
  });

  it("a message sealed below this account's join floor is dropped, and its key with it", async () => {
    // This account was invited at rev 5: a message sealed at rev 1 is not its to hold.
    const floor = jest
      .spyOn(await import("@/data/repositories/groupJoinFloor"), "belowPrivateJoinFloor")
      .mockResolvedValue(true);
    await deliver(
      messageOf(bob.userId, "m-2", P + 1, { epoch: 3, key: cardKeyOf(bob, 3) }),
      bob.userId,
    );
    floor.mockRestore();
    expect(dropped("GROUP_BELOW_FLOOR")).toBe(true);
    expect(stored("m-2")).toBeUndefined();
    expect(await heldCard(bob.userId)).toBeNull();
  });

  it("this account's own message, from another of its devices, stores nothing", async () => {
    await deliver(
      messageOf(SELF, "m-2", P + 1, { epoch: 1, key: new Uint8Array(32).fill(7) }),
      SELF,
    );
    expect(stored("m-2")?.sender_id).toBe(SELF);
    // MUTATION: stored — the account keeps a contact's key row for itself, and the
    // keyring carries it to every one of its devices.
    expect(await heldCard(SELF)).toBeNull();
    expect(keyringRows()).toBe(0);
    await afterCommits();
    expect(h.profileReads).toEqual([]);
  });

  it("a higher card epoch already held is not lowered by an older message", async () => {
    await deliver(
      messageOf(bob.userId, "m-new", P + 20, { epoch: 5, key: cardKeyOf(bob, 5) }),
      bob.userId,
    );
    // History read backwards: the older message is opened after the newer one.
    await deliver(
      messageOf(bob.userId, "m-old", P + 2, { epoch: 3, key: cardKeyOf(bob, 3) }),
      bob.userId,
    );
    expect(stored("m-old")?.sender_id).toBe(bob.userId);
    const held = await heldCard(bob.userId);
    // MUTATION: stored whatever the epoch — an author's retired key over its current one.
    expect(held?.epoch).toBe(5);
    expect(bytes(held?.key)).toEqual(bytes(cardKeyOf(bob, 5)));
    expect(handed).toEqual([
      { owner: bob.userId, stored: true },
      { owner: bob.userId, stored: false },
    ]);
  });

  it.each([
    ["oldest first", [0, 1, 2, 3, 4, 5]],
    ["newest first", [5, 4, 3, 2, 1, 0]],
    ["interleaved", [3, 0, 5, 1, 4, 2]],
  ])(
    "messages of three authors opened %s leave all three holding their newest key",
    async (_order, order) => {
      // Two messages each, the second after a rotation of its author's key.
      const history = [
        { who: bob, id: "b-1", epoch: 1 },
        { who: cat, id: "c-1", epoch: 4 },
        { who: dan, id: "d-1", epoch: 2 },
        { who: bob, id: "b-2", epoch: 2 },
        { who: cat, id: "c-2", epoch: 6 },
        { who: dan, id: "d-2", epoch: 3 },
      ];
      for (const at of order) {
        const m = history[at];
        await deliver(
          messageOf(m.who.userId, m.id, P + 10 + at, {
            epoch: m.epoch,
            key: cardKeyOf(m.who, m.epoch),
          }),
          m.who.userId,
        );
      }
      for (const [who, epoch] of [
        [bob, 2],
        [cat, 6],
        [dan, 3],
      ] as const) {
        const held = await heldCard(who.userId);
        expect(held?.epoch).toBe(epoch);
        expect(bytes(held?.key)).toEqual(bytes(cardKeyOf(who, epoch)));
      }
      expect(history.every(m => stored(m.id)?.sender_id === m.who.userId)).toBe(true);
    },
  );

  it("a key that is not newer costs one indexed read and nothing else", async () => {
    await deliver(
      messageOf(bob.userId, "m-2", P + 1, { epoch: 3, key: cardKeyOf(bob, 3) }),
      bob.userId,
    );
    await afterCommits();
    const rowsBefore = keyringRows();
    h.profileReads.length = 0;
    const open = jest.spyOn(fakeSealer, "open");
    const seal = jest.spyOn(fakeSealer, "seal");
    for (const epoch of [3, 2]) {
      const statements: string[] = [];
      const outcome = await h.db.runInTransaction(tx => {
        const counted: Tx = {
          get: (sql, args) => (statements.push(sql), tx.get(sql, args)),
          getAll: (sql, args) => (statements.push(sql), tx.getAll(sql, args)),
          execute: (sql, args) => (statements.push(sql), tx.execute(sql, args)),
          emit: (topic, payload) => (statements.push(`emit ${topic}`), tx.emit(topic, payload)),
        };
        return h.dist.receiveMessageCardKey(
          bob.userId,
          { epoch, key: cardKeyOf(bob, epoch) },
          counted,
        );
      });
      // MUTATION: the held key opened to read its epoch, or the store asked first —
      // every message read opens a sealed key and reads the row twice.
      expect(statements).toHaveLength(1);
      expect(statements[0]).toMatch(/^SELECT epoch FROM profile_keys_in WHERE owner_user_id = \?/);
      expect(outcome.stored).toBe(false);
      outcome.after();
    }
    expect(open).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    expect(keyringRows()).toBe(rowsBefore);
    expect(h.profileReads).toEqual([]);
    expect(h.dbCallsInsideTx).toEqual([]);
    // The read is answered by the table's primary key.
    const planned = h.db.raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT epoch FROM profile_keys_in WHERE owner_user_id = ? AND tier = ?`,
      )
      .all("x", PROFILE_TIER_CARD) as Array<{ detail: string }>;
    expect(planned.map(p => p.detail).join(" ")).toMatch(/SEARCH .* USING .*INDEX/);
  });

  it("the keyring is queued in the message's transaction, and only when a key was stored", async () => {
    // A transaction that rolls back takes the key AND its keyring row with it.
    await expect(
      h.db.runInTransaction(async tx => {
        await storeMessageCardKey(bob.userId, { epoch: 3, key: cardKeyOf(bob, 3) }, tx);
        throw new Error("the message's write failed");
      }),
    ).rejects.toThrow("the message's write failed");
    expect(await heldCard(bob.userId)).toBeNull();
    // MUTATION: queued outside the transaction — a keyring write for a key not held.
    expect(keyringRows()).toBe(0);
    await afterCommits();
    // MUTATION: the profile asked for inside the transaction — a fetch for a key
    // that was rolled back.
    expect(h.profileReads).toEqual([]);

    // Three messages of one author under one epoch: one keyring row, one fetch.
    for (const n of [1, 2, 3]) {
      await deliver(
        messageOf(bob.userId, `m-${n}`, P + n, { epoch: 3, key: cardKeyOf(bob, 3) }),
        bob.userId,
      );
    }
    // MUTATION: queued for every message — three rows.
    expect(keyringRows()).toBe(1);
    await afterCommits();
    expect(h.profileReads).toEqual([{ ids: [bob.userId], reason: "grant-stored" }]);
  });

  it("a failure inside the key's store does not cost the message", async () => {
    jest.spyOn(h.keys, "storeInbound").mockRejectedValue(new Error("the key store is broken"));
    await deliver(
      messageOf(bob.userId, "m-2", P + 1, { epoch: 3, key: cardKeyOf(bob, 3) }),
      bob.userId,
    );
    // MUTATION: rethrown — the deposit's transaction rolls back with the chain
    // step, and the mailbox keeps no second copy of the message.
    expect(stored("m-2")?.sender_id).toBe(bob.userId);
    expect(await heldCard(bob.userId)).toBeNull();
    // Said by name, with the account and never the key.
    const said = step.mock.calls.concat(warn.mock.calls).map(call => JSON.stringify(call));
    expect(said.some(line => line.includes("profile.message_key_failed"))).toBe(true);
    expect(said.join("\n")).not.toContain(Buffer.from(cardKeyOf(bob, 3)).toString("base64"));
    await afterCommits();
    expect(h.profileReads).toEqual([]);
  });

  it("a message with no key is stored as before and hands over nothing", async () => {
    await deliver(messageOf(bob.userId, "m-2", P + 1, null), bob.userId);
    expect(stored("m-2")?.sender_id).toBe(bob.userId);
    expect(handed).toEqual([]);
    expect(await heldCard(bob.userId)).toBeNull();
  });
});

describe("the wiring", () => {
  const root = readFileSync(
    join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
    "utf8",
  );
  const flat = root.replace(/\s+/g, " ");

  it("the planners read this account's card key through the plan's transaction", () => {
    expect(flat).toContain("ownCardKey: tx => profileDistribution.ownCardKey(tx),");
  });

  it("one port stores a message's key for the applier, the sync's open and the reopens, and runs the fetch after the commit", () => {
    // MUTATION: a path left unwired — its messages open with no name on them.
    expect(flat.match(/storeMessageCardKey\(senderUserId, key, tx\)/g)).toHaveLength(4);
    expect(flat).toContain(
      "const outcome = await profileDistribution.receiveMessageCardKey(senderUserId, key, tx);",
    );
    expect(flat).toContain("if (!outcome.stored) return;");
    expect(flat).toContain(
      'afterCommit.afterCommit(tx, async () => outcome.after(), "profile.message_card_key");',
    );
  });

  it("no path of a send asks Ghost Trail before it carries the key", () => {
    const dist = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "profile", "ProfileDistribution.ts"),
      "utf8",
    );
    const body = dist.slice(
      dist.indexOf("async ownCardKey("),
      dist.indexOf("async receiveMessageCardKey("),
    );
    const code = body
      .split("\n")
      .filter(line => !/^\s*(\/\*\*|\*|\/\/)/.test(line))
      .join("\n");
    // MUTATION: an incognito check added to `ownCardKey` — a Ghost Trail member's
    // messages stay nameless.
    expect(code).not.toMatch(/incognito/i);
    expect(code).toContain("PROFILE_TIER_CARD");
    expect(code).not.toContain("PROFILE_TIER_FULL");
  });
});
