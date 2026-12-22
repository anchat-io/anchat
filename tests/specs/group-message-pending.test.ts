/**
 * A group edit that overtakes the message it edits waits, it is never dropped (fuzz F4b,
 * local 0221). The REAL pipeline, puller, waiting and replay repositories and the REAL group
 * content appliers over SQLite; the group opener (the chain step and the certificate) is
 * scripted, as `mailbox-puller.test.ts` scripts it. The events are real decoded bodies, so the
 * kept event's round trip through the own-key seal is the real shape.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  groupDepositBody,
  readGroupDepositBody,
  sealDeposit,
} from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { encodeGroupMessage, readGroupContent } from "@/data/crypto/v2/groupEvent";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { MailboxStateRepository } from "@/data/repositories/MailboxStateRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";
import { MailboxPuller } from "@/infrastructure/delivery/MailboxPuller";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import {
  GROUP_MESSAGE_LANDED,
  groupContentAppliers,
} from "@/infrastructure/delivery/groupEventApplier";
import {
  registerGroupEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
  type OpenedGroupEvent,
} from "@/infrastructure/delivery/interfaces";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const ME = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const GROUP = "33333333-3333-4333-8333-333333333333";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MS = Date.now();
const NOW_MIN = Math.floor(NOW_MS / 60_000);
const POSITION = NOW_MS * POSITION_PER_MS;
const V1 = "a".repeat(32);
const V2 = "b".repeat(32);

let f: LocalDbFixture;
let waiting: DepositWaitingRepository;
let server: FakeMailboxServer;
let acks: number[];
/** What the scripted group opener makes of each marker. */
let eventOf: Map<number, OpenedGroupEvent>;
let landed: number;

const eventFor = (
  marker: number,
  purpose: "message" | "edit",
  text: string,
  versionId: string,
): OpenedGroupEvent => {
  const read = readGroupContent(
    encodeGroupMessage(
      {
        suite: CURRENT_SUITE.id,
        senderUserId: BOB,
        conversationId: GROUP,
        messageId: "m-1",
        versionId,
        purpose,
        sentAtMs: NOW_MS,
        addressed: [],
        rosterVersions: [],
      },
      {
        text,
        // An edit is later than the message it edits (its version's position).
        position: purpose === "edit" ? POSITION + 10 : POSITION,
        logAt: { rev: 1, entryHash: "a".repeat(64) },
        meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
      },
    ),
  );
  return {
    type: purpose === "message" ? "group.message.new" : "group.message.edited",
    eventId: `m-1:${versionId}`,
    conversationId: GROUP,
    position: POSITION,
    depositKind: DEPOSIT_KIND.GROUP,
    body: read,
    sender: { userId: BOB, deviceId: "dev-1" },
    sealedAtMs: NOW_MS,
    depositedMin: NOW_MIN,
    mailboxSeq: marker,
  };
};

const depositFrom = (marker: number): string =>
  toBase64(
    sealDeposit({
      suite: 1,
      mailboxId: MAILBOX,
      recipient: {
        x25519Pub: keys.x25519Pub,
        mlkemPub: keys.mlkemPub,
        deliveryKeysHash: keys.hash,
      },
      kind: DEPOSIT_KIND.GROUP,
      senderUserId: BOB,
      senderDeviceId: "b".repeat(64),
      body: groupDepositBody(new TextEncoder().encode(`{"marker":${marker}}`), new Uint8Array([1])),
      tell: DEPOSIT_TELL.MESSAGE,
    }),
  );
const serve = (marker: number) =>
  server.deposits.push({
    seq: server.nextSeq,
    blob: depositFrom(marker),
    deposited_min: NOW_MIN,
    door_kind: "contact",
  });

function build() {
  // eslint-disable-next-line prefer-const
  let puller: MailboxPuller;
  const outcome = (marker: number, seq: number): OpenOutcome => ({
    kind: "groupEvent",
    event: { ...eventOf.get(marker)!, mailboxSeq: seq },
  });
  const pipeline = new DepositPipeline({
    db: f.db,
    opener: {} as never,
    senderUnknown: () => {
      throw new Error("no sender is unknown here");
    },
    groupOpener: {
      open: async ({ deposit, mailboxSeq }) =>
        outcome(
          (
            JSON.parse(new TextDecoder().decode(readGroupDepositBody(deposit.body).payload)) as {
              marker: number;
            }
          ).marker,
          mailboxSeq,
        ),
      reverify: async () => {
        throw new Error("a group event is never reverified");
      },
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => false,
      readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
    },
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: {
      seal: async bytes => `own:${Buffer.from(bytes.map(b => b ^ 0x5a)).toString("base64")}`,
      open: async sealed =>
        new Uint8Array(Buffer.from(sealed.slice(4), "base64").map(b => b ^ 0x5a)),
    },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: seqs => puller.readHeld(seqs),
    currentMailbox: async () => MAILBOX,
  });
  puller = new MailboxPuller({
    networkBack: () => undefined,
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "mailbox.register") return { mailbox_id: MAILBOX };
        const answer = server.handle(op, payload);
        if (answer === undefined) throw new Error(`unexpected op ${op}`);
        if (op === "mailbox.ack") acks.push(Number(payload.through_seq));
        return answer;
      },
    } as never,
    db: f.db,
    state: new MailboxStateRepository(f.db as never),
    pipeline,
    waiting,
    peekPublicKey: async () => "peek",
    emitter: { emit: () => undefined },
    told: { before: async () => undefined, after: async () => undefined },
  });
  return { puller, pipeline };
}

const row = (id = "m-1") =>
  f.raw
    .prepare(`SELECT encrypted_content, version_id FROM messages WHERE message_id = ?`)
    .get(id) as { encrypted_content: string; version_id: string } | undefined;
const waits = () => f.raw.prepare(`SELECT form, reason, created_ms FROM deposits_waiting`).all();
const seenCount = () =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM dm_events_seen`).get() as { n: number }).n;
const textOf = (r: { encrypted_content: string }) =>
  JSON.parse(Buffer.from(r.encrypted_content.slice(5), "base64").toString()).text;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  waiting = new DepositWaitingRepository(f.db as never);
  server = new FakeMailboxServer(MAILBOX);
  acks = [];
  landed = 0;
  eventOf = new Map();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(GROUP, ME);
  for (const user of [ME, BOB]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`p-${user}`, GROUP, user);
  }
  const infra = {
    messageRepo: new MessageRepository(f.db as never),
    attachmentRepo: new AttachmentRepository(f.db as never),
    reactionRepo: new MessageReactionRepository(f.db as never),
    messagePinRepo: new MessagePinRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    directCrypto: {
      sealForSelf: async (text: string) =>
        `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`,
      openOwn: async (s: string) => JSON.parse(Buffer.from(s.slice(5), "base64").toString()),
      sealAttachmentKey: async (h: string) => `sealed-${h}`,
      openAttachmentKey: async (s: string) => s,
    },
  };
  for (const [type, applier] of groupContentAppliers({
    infra: () => infra as never,
    onMessageCardKey: async () => undefined,
    membership: {
      head: async () => ({
        members: [
          { userId: ME, role: "OWNER", accepted: true, joinedAtSeq: 1 },
          { userId: BOB, role: "MEMBER", accepted: true, joinedAtSeq: 2 },
        ],
      }),
      removedAtMs: async () => null,
      knownBehind: async () => false,
      behindOnDepartures: async () => false,
      followUpReach: async () => ({ kind: "unknown" as const }),
      position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
    },
    selfUserId: ME,
  }))
    registerGroupEvent(type, applier);
  f.emitter.on(GROUP_MESSAGE_LANDED, () => void landed++);
});
afterEach(async () => {
  resetDeliveryRegistry();
  await f.close();
});

describe("an edit that arrives before its message (fuzz F4b)", () => {
  it("is kept OPENED under its own reason, acked, not marked seen, the text not in the clear", async () => {
    const { puller } = build();
    await puller.register();
    eventOf.set(1, eventFor(1, "edit", "the edited text", V2));
    serve(1);
    await puller.pull("wake");
    // MUTATION: dropped as `message-not-held` — the edit is gone and the member keeps the first text.
    expect(waits()).toEqual([
      { form: "opened", reason: "group-message-pending", created_ms: expect.any(Number) },
    ]);
    expect(acks).toEqual([1]);
    expect(row()).toBeUndefined();
    // Nothing was applied, so its replay mark is not kept: the retry is not a replay.
    expect(seenCount()).toBe(0);
    const payload = (
      f.raw.prepare(`SELECT payload FROM deposits_waiting`).get() as { payload: string }
    ).payload;
    expect(payload).not.toContain("the edited text");
    expect(payload).not.toContain(Buffer.from("the edited text").toString("base64"));
  });

  it("stays while the message is absent (keeping its first arrival's age) and is applied when it lands", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    eventOf.set(1, eventFor(1, "edit", "edited", V2));
    eventOf.set(2, eventFor(2, "message", "first", V1));
    serve(1);
    await puller.pull("wake");
    const created = (waits()[0] as { created_ms: number }).created_ms;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    expect(waits()).toEqual([
      { form: "opened", reason: "group-message-pending", created_ms: created },
    ]);
    expect(landed).toBe(0);

    serve(2);
    await puller.pull("wake");
    expect(textOf(row()!)).toBe("first");
    // MUTATION: no emit on the message row's write — the edit waits out the retention.
    expect(landed).toBe(1);
    expect(await waiting.makeDueForReason("group-message-pending", Date.now())).toBe(1);
    await pipeline.retryWaiting();
    expect(textOf(row()!)).toBe("edited");
    expect(row()!.version_id).toBe(V2);
    expect(waits()).toEqual([]);
  });

  it("a row past the retention is dropped by name, not kept for ever", async () => {
    const { puller, pipeline } = build();
    await puller.register();
    eventOf.set(1, eventFor(1, "edit", "edited", V2));
    serve(1);
    await puller.pull("wake");
    f.raw.prepare(`UPDATE deposits_waiting SET created_ms = 1, next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    expect(waits()).toEqual([]);
    expect(row()).toBeUndefined();
  });
});

describe("the transport wakes the wait when the message lands", () => {
  const wire = require("fs").readFileSync(
    require("path").join(__dirname, "../../src/infrastructure/delivery/wireDelivery.ts"),
    "utf8",
  ) as string;
  it("subscribes to the landing, makes the reason due, and unsubscribes", () => {
    // MUTATION: no subscription — the edit waits for the ten-minute round.
    expect(wire).toContain("declareCommand(GROUP_MESSAGE_LANDED)");
    expect(wire).toMatch(
      /on\(GROUP_MESSAGE_LANDED[\s\S]*makeDueForReason\("group-message-pending"/,
    );
    expect(wire).toContain("offLanded()");
  });
});
