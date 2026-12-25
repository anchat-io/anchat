/**
 * A parked sender key and the message behind it open in ONE retry pass, key first (private group df608e46…).
 *
 * The sequence on the joiner's phone: its accept landed (log rev 2). The inviter applied the
 * accept, rekeyed at once (rev 3: the membership hash is unchanged, the tail moved) and minted
 * its next epoch at that tail, so its key names rev 3. The key's deposit came before the rev 3
 * notice: parked `group-state-ahead`. The message it sealed (the re-addressed one) came next:
 * `awaiting-key`. Then the log reached rev 3 and the head-moved wake ran a retry pass, which
 * applied the key — and left the message to a second pass started by a listener after the
 * commit, which the open chat never saw in time.
 *
 * REAL: the pipeline, the waiting and replay repositories over SQLite, the sender-key applier
 * (`senderKeyApplier` → `receiveSenderKey` → `acceptDistribution`'s log-rev rule) and a real
 * distribution. Scripted: the outer opens (session step, certificate) and the chain store.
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
import { LABEL_SENDER_KEY_DISTRIBUTION, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { encodeDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline, type PulledDeposit } from "@/infrastructure/delivery/depositPipeline";
import { senderKeyApplier } from "@/infrastructure/delivery/senderKeyCarrier";
import { SENDER_KEY_LANDED } from "@/infrastructure/delivery/senderKeyLanded";
import {
  registerDeliveryEvent,
  registerGroupEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
  type OpenedDmEvent,
  type OpenedGroupEvent,
} from "@/infrastructure/delivery/interfaces";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const PIXEL = "04d43dcf-0f58-4e9c-a69b-52b11a8afe16";
const PIXEL_DEVICE = "p".repeat(64);
const GROUP = "df608e46-2349-4a1e-ba80-595de75eb043";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);
/** The membership in force from rev 2 (the accept) on both phones: a rekey does not change it. */
const MEMBERSHIP = fill(32, 7);
const KEY_SEQ = 66;
const MESSAGE_SEQ = 68;

let f: LocalDbFixture;
let waiting: DepositWaitingRepository;
/** The server's mailbox: a key wait stays there and is read back by seq. */
let server: FakeMailboxServer;
/** A page as the server served it: the pipeline settles it, the server keeps what is held. */
function pageOf(p: DepositPipeline, deposits: PulledDeposit[]) {
  server.deposits.push(...deposits);
  return p.processPage(MAILBOX, deposits);
}
/** The log tail this phone holds. */
let tailRev: number;
/** What happened, in order: the key stored, the message opened, the waits seen. */
let journal: string[];
let heldKeys: Set<string>;
/** How often the message's chain was asked to open it (each ask steps a real chain). */
let groupOpens: number;
/** The opens of each group deposit, by its mailbox seq. */
let opensOf: Map<number, number>;
/** Group deposits sealed under a key the sender never hands out: they wait whatever lands. */
let neverOpens: Set<number>;

const chain = (): ChainVerdict =>
  ({
    kind: "verified",
    head: MEMBERSHIP,
    hashes: [fill(32, 1), MEMBERSHIP],
    members: [{ userId: PIXEL, status: "ACCEPTED" }],
    membersAt: [[{ userId: PIXEL }], [{ userId: PIXEL }]],
    headAuthorUserId: PIXEL,
    log: { revs: [0, 2], headRev: tailRev },
  }) as unknown as ChainVerdict;

/** The inviter's key: epoch 2, bound at ITS tail (rev 3, the rekey after the accept). */
const keyInner = sealLabelled(
  LABEL_SENDER_KEY_DISTRIBUTION,
  encodeDistribution({
    groupId: GROUP,
    epoch: 2,
    senderUserId: PIXEL,
    senderDeviceId: PIXEL_DEVICE,
    chainKey: fill(32, 3),
    signingPublicKey: fill(32, 4),
    messageNumber: 0,
    groupStateHash: MEMBERSHIP,
    groupStateRev: 3,
  }),
  1,
);

const deposit = (seq: number, kind: number, body: Uint8Array): PulledDeposit => ({
  seq,
  deposited_min: NOW_MIN,
  door_kind: "contact",
  deposit_id: seq.toString(16).padStart(32, "0"),
  blob: toBase64(
    sealDeposit({
      suite: 1,
      mailboxId: MAILBOX,
      recipient: {
        x25519Pub: keys.x25519Pub,
        mlkemPub: keys.mlkemPub,
        deliveryKeysHash: keys.hash,
      },
      kind,
      senderUserId: PIXEL,
      senderDeviceId: PIXEL_DEVICE,
      body,
      tell: DEPOSIT_TELL.MESSAGE,
    }),
  ),
});

const keyDeposit = (seq = KEY_SEQ) => deposit(seq, DEPOSIT_KIND.RATCHET, new Uint8Array([2, seq]));
const messageDeposit = (seq = MESSAGE_SEQ) =>
  deposit(
    seq,
    DEPOSIT_KIND.GROUP,
    groupDepositBody(new TextEncoder().encode('{"m":1}'), new Uint8Array([1])),
  );

function build(): DepositPipeline {
  return new DepositPipeline({
    db: f.db,
    // The pairwise open: the key's control event, as the session and certificate prove it.
    opener: {
      open: async ({ mailboxSeq }): Promise<OpenOutcome> => ({
        kind: "event",
        event: {
          type: "group.sender-key",
          // One control event per deposit: each key is its own event to the replay mark.
          eventId: mailboxSeq.toString(16).padStart(32, "0"),
          conversationId: GROUP,
          body: { inner: keyInner },
          sender: { userId: PIXEL, deviceId: PIXEL_DEVICE },
          depositedMin: NOW_MIN,
          mailboxSeq,
          depositKind: DEPOSIT_KIND.RATCHET,
        } as unknown as OpenedDmEvent,
      }),
      reverify: async () => {
        throw new Error("nothing here is reverified");
      },
    },
    // The group open: under the sender's chain, which is held once the key landed.
    groupOpener: {
      open: async ({ deposit: d, mailboxSeq }): Promise<OpenOutcome> => {
        readGroupDepositBody(d.body);
        groupOpens += 1;
        opensOf.set(mailboxSeq, (opensOf.get(mailboxSeq) ?? 0) + 1);
        if (!heldKeys.has(`${PIXEL}:2`) || neverOpens.has(mailboxSeq)) {
          return { kind: "wait", reason: "awaiting-key", senderUserId: PIXEL };
        }
        return {
          kind: "groupEvent",
          event: {
            type: "group.message.new",
            eventId: "m".repeat(32),
            conversationId: GROUP,
            position: Date.now() * 1024,
            depositKind: DEPOSIT_KIND.GROUP,
            body: {} as never,
            sender: { userId: PIXEL, deviceId: PIXEL_DEVICE },
            sealedAtMs: Date.now(),
            depositedMin: NOW_MIN,
            mailboxSeq,
          } as OpenedGroupEvent,
        };
      },
      reverify: async () => {
        throw new Error("nothing here is reverified");
      },
    },
    senderUnknown: () => {
      throw new Error("the sender is known here");
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => false,
      readReplyDoor: async () => ({ userId: PIXEL, rosterCurrent: true }),
    },
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: {
      seal: async bytes => `own:${Buffer.from(bytes.map(b => b ^ 0x5a)).toString("base64")}`,
      open: async sealed =>
        new Uint8Array(Buffer.from(sealed.slice(4), "base64").map(b => b ^ 0x5a)),
    },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async seqs => server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
  });
}

const waits = () =>
  f.raw
    .prepare(`SELECT mailbox_seq, reason FROM deposits_waiting ORDER BY mailbox_seq`)
    .all() as Array<{ mailbox_seq: number; reason: string }>;

beforeEach(async () => {
  f = await makeLocalDb();
  server = new FakeMailboxServer(MAILBOX);
  f.emitter.declareCommand(SENDER_KEY_LANDED);
  waiting = new DepositWaitingRepository(f.db as never);
  tailRev = 2;
  journal = [];
  heldKeys = new Set();
  groupOpens = 0;
  opensOf = new Map();
  neverOpens = new Set();
  resetDeliveryRegistry();
  registerDeliveryEvent(
    "group.sender-key",
    senderKeyApplier({
      keys: {
        loadPeer: async () => null,
        save: async (k: { key: { senderUserId: string; epoch: number } }) => {
          heldKeys.add(`${k.key.senderUserId}:${k.key.epoch}`);
          journal.push("key");
        },
      },
      chainFor: async () => chain(),
      askForState: async () => void journal.push("asked-for-state"),
      selfUserId: "c963cde4-32f9-4d46-a04c-fddf25f33b5f",
      keyLanded: () => undefined,
      afterCommit: (_tx: unknown, work: () => void) => work(),
    } as never),
  );
  registerGroupEvent("group.message.new", {
    apply: async e => void journal.push(`message:${e.mailboxSeq}`),
  });
});

afterEach(async () => {
  resetDeliveryRegistry();
  await f.close();
});

it("a key bound at the inviter's rekey tail parks on a phone that holds only the accept", async () => {
  const pipeline = build();
  await pageOf(pipeline, [keyDeposit()]);
  // As seen on a phone: the binding names rev 3, this phone's tail is rev 2.
  expect(journal).toEqual(["asked-for-state"]);
  expect(waits()).toEqual([{ mailbox_seq: KEY_SEQ, reason: "group-state-ahead" }]);
});

it("when the state lands, the parked key and the message behind it open in the same pass, key first", async () => {
  const pipeline = build();
  // Wakes another pass would come from: none is wired, so only this pass can open the message.
  const listened: string[] = [];
  f.emitter.on(SENDER_KEY_LANDED, () => void listened.push("landed"));

  await pageOf(pipeline, [keyDeposit()]);
  await pageOf(pipeline, [messageDeposit()]);
  expect(waits()).toEqual([
    { mailbox_seq: KEY_SEQ, reason: "group-state-ahead" },
    { mailbox_seq: MESSAGE_SEQ, reason: "group-key-pending" },
  ]);

  // The log reached rev 3: the head-moved wake, as `wireDelivery` runs it.
  tailRev = 3;
  await waiting.makeDueForReason("group-state-ahead", Date.now());
  await pipeline.retryWaiting();

  // MUTATION: `makeKeyWaitsDue` left out of `retryStateAhead` — the message stays
  // `group-key-pending` after the pass (as on the phone: shown only by a later retry).
  // MUTATION: the opened rows asked after the held lanes — the same.
  expect(journal).toEqual(["asked-for-state", "key", `message:${MESSAGE_SEQ}`]);
  expect(waits()).toEqual([]);
  expect(listened).toEqual(["landed"]);
});

it("two passes asked at once take each waiting row once", async () => {
  const pipeline = build();
  await pageOf(pipeline, [keyDeposit()]);
  await pageOf(pipeline, [messageDeposit()]);
  tailRev = 3;
  // Both rows due at once (a doors-changed wake, say): two passes would each read both.
  await waiting.makeDueFor(PIXEL, Date.now());

  // The head-moved wake and the key-landed wake, side by side.
  // MUTATION: no single flight in `retryWaiting` — both passes read the same rows due: the
  // message's chain is asked to open it a second time (on a device, a refused second step).
  await Promise.all([pipeline.retryWaiting(), pipeline.retryWaiting()]);
  // Once while the key was missing (the page), once in the pass.
  expect(groupOpens).toBe(2);
  expect(journal.filter(j => j === "key")).toHaveLength(1);
  expect(journal.filter(j => j.startsWith("message:"))).toHaveLength(1);
  expect(waits()).toEqual([]);
});

it("a sender's many keys and waiting messages cost each deposit one open and the pass 1 + K reads", async () => {
  // A co-member deposits M messages under a key it never hands out, and K controls
  // that park and apply on one head move.
  const pipeline = build();
  const KEYS = [10, 11, 12];
  const JUNK = [20, 21, 22, 23, 24];
  for (const seq of JUNK) neverOpens.add(seq);
  await pageOf(
    pipeline,
    KEYS.map(seq => keyDeposit(seq)),
  );
  await pageOf(
    pipeline,
    JUNK.map(seq => messageDeposit(seq)),
  );
  expect(waits()).toHaveLength(KEYS.length + JUNK.length);

  tailRev = 3;
  await waiting.makeDueForReason("group-state-ahead", Date.now());
  const opened = jest.spyOn(waiting, "dueOpened");
  const woken = jest.spyOn(waiting, "wokenHeld");
  await pipeline.retryWaiting();

  expect(journal.filter(j => j === "key")).toHaveLength(KEYS.length);
  // MUTATION: each key's waits read again after it — each waiting message is re-opened by every
  // later key of its sender (1 + 3 here, K×M opens in all).
  for (const seq of JUNK) expect(opensOf.get(seq)).toBe(2);
  // One pass, each lane read once: the keys wake the messages in their own transactions, and the
  // held lanes read after the opened rows take them. The messages that wait again END nothing, so
  // no further round is asked.
  // MUTATION: a re-wait counted as settled — round after round re-reads the whole backlog.
  expect(opened).toHaveBeenCalledTimes(1);
  expect(woken).toHaveBeenCalledTimes(1);
  // They wait again, each once, for the next round.
  expect(waits().filter(w => w.reason === "group-key-pending")).toHaveLength(JUNK.length);
});
