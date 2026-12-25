/**
 * A direct message kept before its chat is laid, end to end through the REAL deposit pipeline
 * on a real local database: the event is opened and kept (`dm-pending`), never asked again by
 * the clock; the chat is laid (`projectDm`, as an accept or a contact record lays it); the
 * parked lane applies what was kept, in mailbox order; an edit or a delete that lands after the
 * laying but before the kept message applies runs behind it; a relation that ends drops it.
 * The opener is scripted (it hands back the event made for each mailbox position).
 */
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { decodeDmEvent, encodeDmDeleted, encodeDmMessage } from "@/data/crypto/v2/dmEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { newContact } from "@/infrastructure/delivery/doorKeeper";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenedDmEvent,
} from "@/infrastructure/delivery/interfaces";
import { eraseDm, layDmFromRecord, projectDm } from "@/core/use-cases/dm/dmRelation";
import { DEPOSITS_WAITING } from "@/config/deliveryTiming";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { testOwnSeal } from "../helpers/w1Party";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const DM = "33333333-3333-4333-8333-333333333333";
const MAILBOX = "0123456789abcdef0123456789abcdef";
const SENDER_DEVICE = "b".repeat(64);
const keys = deliveryKeyFromSecrets(
  1,
  new Uint8Array(32).fill(0x41),
  new Uint8Array(64).fill(0x42),
);

let f: LocalDbFixture;
let clock: number;
let NOW_MIN: number;
let position: number;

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

beforeEach(async () => {
  f = await makeLocalDb();
  clock = Date.now();
  NOW_MIN = Math.floor(clock / 60_000);
  position = clock * POSITION_PER_MS;
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  resetDeliveryRegistry();
  const infra = {
    messageRepo: new MessageRepository(f.db as never),
    receiptRepo: new MessageReceiptRepository(f.db as never),
    reactionRepo: new MessageReactionRepository(f.db as never),
    messagePinRepo: new MessagePinRepository(f.db as never),
    attachmentRepo: new AttachmentRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    directCrypto: own,
  };
  for (const [type, applier] of dmContentAppliers({
    infra: () => infra as never,
    selfUserId: () => ME,
  })) {
    registerDmEvent(type, applier);
  }
  // The peer asked: this device holds the relation, its chat not laid yet (a hidden request).
  f.raw
    .prepare(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
       VALUES ('r-peer', 'contact', ?, 1, 1, 1, ?, 0)`,
    )
    .run(
      PEER,
      JSON.stringify(
        newContact({
          conversationId: DM,
          generation: 1,
          state: "requested_in",
          at: clock,
          previous: null,
        }),
      ),
    );
});
afterEach(async () => {
  jest.restoreAllMocks();
  resetDeliveryRegistry();
  await f.close();
});

const message = (
  messageId: string,
  offset: number,
  versionId = "b".repeat(32),
  purpose: "message" | "edit" = "message",
) =>
  encodeDmMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: PEER,
      conversationId: DM,
      messageId,
      versionId,
      purpose,
      sentAtMs: Math.floor((position + offset) / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: `text of ${messageId}`,
      position: position + offset,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

function opened(seq: number, type: OpenedDmEvent["type"], body: Uint8Array): OpenedDmEvent {
  return {
    type,
    eventId: seq.toString(16).padStart(32, "0"),
    conversationId: DM,
    body: decodeDmEvent(body, 1),
    sender: { userId: PEER, deviceId: SENDER_DEVICE },
    depositedMin: NOW_MIN,
    mailboxSeq: seq,
    depositKind: DEPOSIT_KIND.RATCHET,
    doorKind: "contact",
  } as OpenedDmEvent;
}

function pipeline(bySeq: Map<number, OpenedDmEvent>) {
  return new DepositPipeline({
    db: f.db as never,
    opener: {
      open: async ({ mailboxSeq }: { mailboxSeq: number }) => ({
        kind: "event",
        event: { ...bySeq.get(mailboxSeq)!, mailboxSeq },
      }),
      reverify: async () => {
        throw new Error("a kept event is applied again, never reverified");
      },
    },
    senderUnknown: () => {
      throw new Error("the sender's roster is held");
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => true,
      readReplyDoor: async () => ({ userId: PEER, rosterCurrent: true }),
    },
    waiting: new DepositWaitingRepository(f.db as never),
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: testOwnSeal,
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async () => {
      throw new Error("nothing is held unopened here");
    },
    currentMailbox: async () => MAILBOX,
    now: () => clock,
  } as never);
}

const page = (p: DepositPipeline, seqs: number[]) =>
  p.processPage(
    MAILBOX,
    seqs.map(seq => ({
      seq,
      blob: toBase64(
        sealDeposit({
          suite: 1,
          mailboxId: MAILBOX,
          recipient: {
            x25519Pub: keys.x25519Pub,
            mlkemPub: keys.mlkemPub,
            deliveryKeysHash: keys.hash,
          },
          kind: DEPOSIT_KIND.RATCHET,
          senderUserId: PEER,
          senderDeviceId: SENDER_DEVICE,
          body: new Uint8Array([ENVELOPE_RATCHET, 7]),
          tell: DEPOSIT_TELL.NOTHING,
        }),
      ),
      deposited_min: NOW_MIN,
      door_kind: "contact",
    })) as never,
  );

const kept = () =>
  f.raw
    .prepare(
      `SELECT reason, mailbox_seq, next_try_ms, created_ms, payload FROM deposits_waiting ORDER BY mailbox_seq`,
    )
    .all() as Array<{
    reason: string;
    mailbox_seq: number;
    next_try_ms: number;
    created_ms: number;
    payload: string;
  }>;
const messages = () =>
  (
    f.raw
      .prepare(
        `SELECT message_id, version_id FROM messages WHERE conversation_id = ? AND deleted_at IS NULL ORDER BY created_seq`,
      )
      .all(DM) as Array<{ message_id: string; version_id: string }>
  ).map(m => `${m.message_id}@${m.version_id.slice(0, 1)}`);

const lay = () =>
  f.db.runInTransaction(tx =>
    projectDm(tx, {
      selfUserId: ME,
      peerUserId: PEER,
      conversationId: DM,
      state: "active",
      at: new Date(clock).toISOString(),
    }),
  );

describe("through the real pipeline", () => {
  it("keeps a message for a chat not laid, never asks it again by the clock, and applies it once the chat is laid", async () => {
    const p = pipeline(new Map([[1, opened(1, "message.new", message("m-1", 5))]]));
    await page(p, [1]);
    const [row] = kept();
    // MUTATION: dropped — the peer's first message is lost.
    expect(row).toMatchObject({ reason: "dm-pending", mailbox_seq: 1 });
    expect(JSON.parse(row.payload).dm_conversation).toBe(DM);
    expect(messages()).toEqual([]);
    // Due only at the retention, never by the ten-minute round.
    // MUTATION: the ten-minute round — every kept message is opened and sealed again each round.
    expect(row.next_try_ms).toBe(row.created_ms + DEPOSITS_WAITING.expireAfterMs);
    // Ten minutes, a day: nothing applies it before its chat is laid, and its kept copy stays as
    // it was (not opened and sealed again).
    clock += 24 * 3_600_000;
    await p.applyParked();
    await p.retryWaiting();
    expect(messages()).toEqual([]);
    expect(kept()).toEqual([row]);

    await lay();
    await p.applyParked();
    expect(messages()).toEqual(["m-1@b"]);
    expect(kept()).toEqual([]);
  });

  it("an edit and a delete that land after the laying wait behind their kept messages", async () => {
    const bySeq = new Map([
      [1, opened(1, "message.new", message("m-1", 5))],
      [2, opened(2, "message.new", message("m-2", 6))],
      [3, opened(3, "message.edited", message("m-1", 7, "c".repeat(32), "edit"))],
      [
        4,
        opened(
          4,
          "message.deleted",
          encodeDmDeleted({
            eventId: "d".repeat(32),
            conversationId: DM,
            messageIds: ["m-2"],
            deletedAt: new Date(clock).toISOString(),
            position: position + 8,
          }),
        ),
      ],
    ]);
    const p = pipeline(bySeq);
    await page(p, [1, 2]);
    await lay();
    // The parked lane has not run yet: the edit and the delete arrive first.
    await page(p, [3, 4]);
    // MUTATION: dropped for missing its message — the edit is lost, the deleted message comes back.
    expect(kept().map(r => r.mailbox_seq)).toEqual([1, 2, 3, 4]);
    // The laying released on the wall clock; the pipeline's clock reads it now.
    clock = Date.now() + 1_000;
    await p.applyParked();
    expect(messages()).toEqual(["m-1@c"]);
    expect(kept()).toEqual([]);
  });

  it("a delete of a held and a kept message waits for the kept one, so neither comes back", async () => {
    const bySeq = new Map([
      [1, opened(1, "message.new", message("m-2", 5))],
      [2, opened(2, "message.new", message("m-1", 6))],
      [
        3,
        opened(
          3,
          "message.deleted",
          encodeDmDeleted({
            eventId: "e".repeat(32),
            conversationId: DM,
            messageIds: ["m-1", "m-2"],
            deletedAt: new Date(clock).toISOString(),
            position: position + 8,
          }),
        ),
      ],
    ]);
    const p = pipeline(bySeq);
    await page(p, [1]);
    await lay();
    clock = Date.now() + 1_000;
    // m-1 lands in the laid chat at once; the delete names it and the still-kept m-2.
    await page(p, [2, 3]);
    await p.applyParked();
    // MUTATION: only when none is held — m-2 comes back after the delete ran.
    expect(messages()).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it("a relation that ends drops what was kept for its chat", async () => {
    const p = pipeline(new Map([[1, opened(1, "message.new", message("m-1", 5))]]));
    await page(p, [1]);
    expect(kept()).toHaveLength(1);
    await f.db.runInTransaction(tx =>
      eraseDm(tx, { selfUserId: ME, conversationId: DM, reason: "deleted" }),
    );
    // MUTATION: left — a refused requester's messages stay on the device, sealed, for 30 days.
    expect(kept()).toEqual([]);
  });

  it("past the retention a kept event is not kept again", async () => {
    const p = pipeline(new Map([[1, opened(1, "message.new", message("m-1", 5))]]));
    await page(p, [1]);
    clock += 31 * 24 * 3_600_000;
    await p.retryWaiting();
    expect(kept()).toEqual([]);
  });

  it("at the retention, a kept message that comes due with no chat laid is dropped, not kept again", async () => {
    const p = pipeline(new Map([[1, opened(1, "message.new", message("m-1", 5))]]));
    await page(p, [1]);
    const [row] = kept();
    clock = row.created_ms + DEPOSITS_WAITING.expireAfterMs;
    // The parked lane takes it at its retention (the sweep of expired waits is not run here).
    // MUTATION: kept again past the retention — the row rolls on for another 30 days.
    await p.applyParked();
    expect(kept()).toEqual([]);
    expect(messages()).toEqual([]);
  });

  it("a sender's kept messages are bounded: the oldest goes when the bound is reached", async () => {
    const bound = DEPOSITS_WAITING as { dmPendingPerSender: number };
    const original = bound.dmPendingPerSender;
    bound.dmPendingPerSender = 2;
    try {
      const p = pipeline(
        new Map([
          [1, opened(1, "message.new", message("m-1", 5))],
          [2, opened(2, "message.new", message("m-2", 6))],
          [3, opened(3, "message.new", message("m-3", 7))],
        ]),
      );
      await page(p, [1, 2, 3]);
      // MUTATION: no room made in the pipeline — one sender fills the device without bound.
      expect(kept().map(r => r.mailbox_seq)).toEqual([2, 3]);
    } finally {
      bound.dmPendingPerSender = original;
    }
  });

  it("a closed record for a chat not held drops what was kept for it", async () => {
    const p = pipeline(new Map([[1, opened(1, "message.new", message("m-1", 5))]]));
    await page(p, [1]);
    expect(kept()).toHaveLength(1);
    await f.db.runInTransaction(tx =>
      layDmFromRecord(tx, {
        selfUserId: ME,
        peerUserId: PEER,
        contact: {
          ...newContact({
            conversationId: DM,
            generation: 1,
            state: "closed",
            at: clock,
            previous: null,
          }),
          ended_conv: DM,
        },
      }),
    );
    // MUTATION: left — the content of a chat deleted on a sibling stays sealed for 30 days.
    expect(kept()).toEqual([]);
  });

  it("a co-member record that ended the chat drops what was kept for it, the peer still in a group", async () => {
    const p = pipeline(new Map([[1, opened(1, "message.new", message("m-1", 5))]]));
    await page(p, [1]);
    expect(kept()).toHaveLength(1);
    await f.db.runInTransaction(tx =>
      layDmFromRecord(tx, {
        selfUserId: ME,
        peerUserId: PEER,
        contact: {
          ...newContact({
            conversationId: `co-member:${PEER}`,
            generation: 1,
            state: "co_member",
            at: clock,
            previous: null,
          }),
          ended_conv: DM,
        },
      }),
    );
    // MUTATION: only for a closed record — a chat deleted on a sibling with a peer who shares a
    //   group stays sealed here for 30 days.
    expect(kept()).toEqual([]);
  });
});
