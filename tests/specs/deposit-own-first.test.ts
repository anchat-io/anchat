/**
 * A page's deposits in seq order, a sibling's read and acts included, and the own roster read at
 * the stack's start (B1/B2) — on real SQLite, with the real DM and group
 * appliers.
 *
 * A sibling's read receipt and the peer's message it reads come in one page from two senders, in
 * seq order. The receipt is a position, so the chat ends read once the page committed,
 * whichever lands first; a sibling's act on a peer's message (an admin's delete) lands after the
 * message it acts on, as the page orders them. (An early open of own receipts was built and
 * removed: it touched session state speculatively for a one-commit transient the catch-up's
 * coalescing already hides.)
 *
 * RULE: every assertion traces to a sentence of `depositPipeline.ts` (`processPage`,
 * `readOwnRoster`, `DepositPipelineDeps.selfUserId`), `readThrough.ts` or `wireDelivery.ts`
 * (`serving`).
 */
import { readFileSync } from "fs";
import { join } from "path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  decodeDmEvent,
  encodeDmMessage,
  encodeDmReceipt,
  type DmContentEventType,
} from "@/data/crypto/v2/dmEvent";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { DepositPipeline, type HeldRead } from "@/infrastructure/delivery/depositPipeline";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { OWN_READ_LANDED } from "@/infrastructure/delivery/ownReadLanded";
import { groupContentAppliers } from "@/infrastructure/delivery/groupEventApplier";
import {
  encodeGroupDeleted,
  encodeGroupMessage,
  readGroupContent,
} from "@/data/crypto/v2/groupEvent";
import { groupDepositBody } from "@/data/crypto/v2/deposit";
import {
  registerDmEvent,
  registerGroupEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import type { Tx } from "@/infrastructure/db";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const CHAT = "33333333-3333-4333-8333-333333333333";
const GROUP = "55555555-5555-4555-8555-555555555555";
const DEVICE = "b".repeat(64);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);
const P = (NOW_MIN - 1) * 60_000 * POSITION_PER_MS + 5;

const blobFrom = (sender: string, group = false) =>
  toBase64(
    sealDeposit({
      suite: 1,
      mailboxId: MAILBOX,
      recipient: {
        x25519Pub: keys.x25519Pub,
        mlkemPub: keys.mlkemPub,
        deliveryKeysHash: keys.hash,
      },
      kind: group ? DEPOSIT_KIND.GROUP : DEPOSIT_KIND.RATCHET,
      senderUserId: sender,
      senderDeviceId: DEVICE,
      body: group
        ? groupDepositBody(new TextEncoder().encode("{}"), new Uint8Array(0))
        : new Uint8Array([ENVELOPE_RATCHET, 7]),
      tell: DEPOSIT_TELL.NOTHING,
    }),
  );
const served = (seq: number, sender: string, group = false): ServedDeposit =>
  ({
    seq,
    blob: blobFrom(sender, group),
    deposited_min: NOW_MIN,
    door_kind: "contact",
  }) as ServedDeposit;

let f: LocalDbFixture;
let server: FakeMailboxServer;
/** What each seq opens to, by the real opener's shape: the event and its sender. */
let opens: Map<
  number,
  { type: DmContentEventType; body: Uint8Array; sender: string; group?: true }
>;
let fresh: Set<string>;
/** The seqs in the order the opener was asked (a hoist that rolled back included). */
let openOrder: number[];
let refreshed: string[];
/** CHAT's unread count after each commit of the pipeline's transactions. */
let unreadAtCommits: number[];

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

const unread = () => new MessageRepository(f.db as never).getTotalUnreadCount(ME);

function opener() {
  return {
    open: async ({
      mailboxSeq,
      depositedMin,
      deposit,
    }: {
      mailboxSeq: number;
      depositedMin: number;
      deposit: { kind: number };
    }): Promise<OpenOutcome> => {
      const o = opens.get(mailboxSeq)!;
      openOrder.push(mailboxSeq);
      if (o.group) {
        const read = readGroupContent(o.body);
        return {
          kind: "groupEvent",
          event: {
            type: read.type,
            eventId: `${mailboxSeq}`.padStart(32, "0"),
            conversationId: GROUP,
            position: 1,
            depositKind: deposit.kind,
            body: read,
            sender: { userId: o.sender, deviceId: DEVICE },
            sealedAtMs: Date.now(),
            depositedMin,
            mailboxSeq,
          },
        } as OpenOutcome;
      }
      return {
        kind: "event",
        event: {
          type: o.type,
          eventId: `${mailboxSeq}`.padStart(32, "0"),
          body: decodeDmEvent(o.body, 1),
          sender: { userId: o.sender, deviceId: DEVICE },
          depositedMin,
          mailboxSeq,
          depositKind: deposit.kind,
        },
      } as OpenOutcome;
    },
    reverify: async (): Promise<never> => {
      throw new Error("nothing was kept opened");
    },
  };
}

function pipeline(self: string | null = ME) {
  return new DepositPipeline({
    db: {
      async runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
        const out = await f.db.runInTransaction(fn);
        unreadAtCommits.push(await unread());
        return out;
      },
    },
    opener: opener() as never,
    groupOpener: opener() as never,
    senderUnknown: () => undefined,
    rosters: {
      isFresh: async userId => fresh.has(userId),
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async userId => {
        refreshed.push(userId);
        fresh.add(userId);
        return true;
      },
      holdsReadDoor: async () => true,
      readReplyDoor: async () => ({ userId: PEER, rosterCurrent: true }),
    },
    waiting: new DepositWaitingRepository(f.db as never),
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: {
      seal: async bytes => `own:${Buffer.from(bytes).toString("base64")}`,
      open: async sealed => new Uint8Array(Buffer.from(sealed.slice(4), "base64")),
    },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      server.handle("mailbox.pull", { seqs: [...seqs] }) as HeldRead,
    currentMailbox: async () => MAILBOX,
    selfUserId: self ?? undefined,
  });
}

function pageOf(p: DepositPipeline, deposits: ServedDeposit[]) {
  server.deposits.push(...deposits);
  return p.processPage(MAILBOX, deposits as never);
}

const peerMessage = (seq: number) =>
  opens.set(seq, {
    type: "message.new",
    sender: PEER,
    body: encodeDmMessage(
      {
        suite: CURRENT_SUITE.id,
        senderUserId: PEER,
        conversationId: CHAT,
        messageId: "m-1",
        versionId: "b".repeat(32),
        purpose: "message",
        sentAtMs: Math.floor(P / POSITION_PER_MS),
        addressed: [],
        rosterVersions: [],
      },
      {
        text: "hi",
        position: P,
        meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
      },
    ),
  });
const ownReceipt = (seq: number) =>
  opens.set(seq, {
    type: "receipt",
    sender: ME,
    body: encodeDmReceipt({ eventId: "5".repeat(32), conversationId: CHAT, readThrough: P }),
  });

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  f.emitter.declareCommand(OWN_READ_LANDED);
  server = new FakeMailboxServer(MAILBOX);
  opens = new Map();
  fresh = new Set([ME, PEER]);
  openOrder = [];
  refreshed = [];
  unreadAtCommits = [];
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(CHAT, ME);
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(GROUP, ME);
  for (const conv of [CHAT, GROUP]) {
    for (const user of [ME, PEER]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
           VALUES (?, ?, ?, 'ACCEPTED', 't')`,
        )
        .run(`p-${conv}-${user}`, conv, user);
    }
  }
  resetDeliveryRegistry();
  const infra = {
    messageRepo: new MessageRepository(f.db as never),
    attachmentRepo: new AttachmentRepository(f.db as never),
    reactionRepo: new MessageReactionRepository(f.db as never),
    messagePinRepo: new MessagePinRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    directCrypto: own,
  };
  for (const [type, applier] of dmContentAppliers({
    infra: () => infra as never,
    selfUserId: () => ME,
  })) {
    registerDmEvent(type, applier);
  }
  for (const [type, applier] of groupContentAppliers({
    infra: () => infra as never,
    onMessageCardKey: async () => undefined,
    membership: {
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
    },
    selfUserId: ME,
  })) {
    registerGroupEvent(type, applier);
  }
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

describe("a page in seq order: a sibling's read and acts", () => {
  it("a page [peer message, own receipt] ends unread 0 once the page committed", async () => {
    peerMessage(10);
    ownReceipt(11);
    expect(await pageOf(pipeline(), [served(10, PEER), served(11, ME)])).toBe(11);
    // The message lands unread for one commit, then the read: read once the page committed (the
    // catch-up's coalescing re-reads the list at that commit).
    expect(unreadAtCommits).toEqual([1, 0]);
    expect(await unread()).toBe(0);
  });

  it("a page [own receipt, peer message] ends unread 0: the position stands without its message", async () => {
    ownReceipt(10);
    peerMessage(11);
    expect(await pageOf(pipeline(), [served(10, ME), served(11, PEER)])).toBe(11);
    // MUTATION (readThrough.ts: the message required, `advanceReadPosition` not called): unread 1.
    expect(unreadAtCommits).toEqual([0, 0]);
    expect(await unread()).toBe(0);
  });

  it("with the peer stale: its keys read in the page, the message lands in order, read once the page committed", async () => {
    fresh.delete(PEER);
    peerMessage(10);
    ownReceipt(11);
    const p = pipeline();
    expect(await pageOf(p, [served(10, PEER), served(11, ME)])).toBe(11);
    // As a fresh peer's: nothing held to be opened again from the network.
    // MUTATION (held "stale" in the page): a waiting row, and the message lands after the pass.
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM messages`).get()).toEqual({ n: 1 });
    expect(unreadAtCommits).toEqual([1, 0]);
    expect(await unread()).toBe(0);
  });

  it("a page [peer group message, own delete of it] ends with the message deleted", async () => {
    const at = P + 10;
    opens.set(5, {
      type: "message.new",
      group: true,
      sender: PEER,
      body: encodeGroupMessage(
        {
          suite: CURRENT_SUITE.id,
          senderUserId: PEER,
          conversationId: GROUP,
          messageId: "g-1",
          versionId: "b".repeat(32),
          purpose: "message",
          sentAtMs: Math.floor(at / POSITION_PER_MS),
          addressed: [],
          rosterVersions: [],
        },
        {
          text: "hi group",
          position: at,
          logAt: { rev: 1, entryHash: "a".repeat(64) },
          meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
        },
      ),
    } as never);
    // This account, an admin, deleted it on its other device.
    opens.set(9, {
      type: "message.deleted",
      group: true,
      sender: ME,
      body: encodeGroupDeleted({
        eventId: "d".repeat(32),
        conversationId: GROUP,
        messageIds: ["g-1"],
        deletedAt: new Date().toISOString(),
        position: at + 1,
      }),
    } as never);
    expect(await pageOf(pipeline(), [served(5, PEER, true), served(9, ME, true)])).toBe(9);
    // MUTATION (own deposits settled ahead of the page's order): the delete lands first, is
    // dropped `message-not-held`, and the message lands after it and stays visible.
    expect(
      f.raw
        .prepare(`SELECT deleted_at IS NOT NULL AS gone FROM messages WHERE message_id = 'g-1'`)
        .get(),
    ).toEqual({ gone: 1 });
  });
});

describe("the own roster is read at the stack's start", () => {
  it("readOwnRoster reads this account's roster, and a sibling's deposit then opens in the page", async () => {
    fresh.delete(ME);
    const p = pipeline();
    p.readOwnRoster();
    await p.senderReadsSettled();
    expect(refreshed).toEqual([ME]);
    ownReceipt(11);
    peerMessage(10);
    expect(await pageOf(p, [served(10, PEER), served(11, ME)])).toBe(11);
    // Nothing waits: the sibling's read was judged by the roster read at the start.
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    expect(await unread()).toBe(0);
  });

  it("a pipeline built without the account cannot read the own roster", () => {
    expect(() => pipeline(null).readOwnRoster()).toThrow(/selfUserId/);
  });

  it("the stack's serving starts it, before the first pull", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "delivery", "wireDelivery.ts"),
      "utf8",
    );
    const serving = src.slice(src.indexOf("async register() {"));
    // MUTATION (wireDelivery: the call removed): the first page files the sibling's read stale.
    expect(serving.indexOf("pipeline.readOwnRoster();")).toBeGreaterThan(-1);
    expect(serving.indexOf("pipeline.readOwnRoster();")).toBeLessThan(
      serving.indexOf('await puller.pull("register");'),
    );
    expect(src).toMatch(/selfUserId: input\.selfUserId,\n/);
  });
});
