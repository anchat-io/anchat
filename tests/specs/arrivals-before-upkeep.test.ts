/**
 * At an account's start the arrived messages are read and stored before start-up upkeep takes
 * a turn on the write connection: upkeep asked while the first pull runs gets its first turn
 * only after the pull's cursor committed.
 *
 * The REAL puller, pipeline and repositories over SQLite, REAL deposits sealed to this device's
 * delivery key, and the REAL gate (`ArrivalsFirst`). Standing in (stated): the session open and
 * the certificate (`DepositOpener`, an event per deposit), the sender's roster (fresh), the
 * event's applier, and the upkeep itself (a job of thirty transactions, as the profile and
 * reconcile passes run at a start).
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { MailboxStateRepository } from "@/data/repositories/MailboxStateRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { MailboxPuller } from "@/infrastructure/delivery/MailboxPuller";
import { ArrivalsFirst } from "@/infrastructure/delivery/servingOrder";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);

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
      kind: DEPOSIT_KIND.RATCHET,
      senderUserId: BOB,
      senderDeviceId: BOB_DEVICE,
      body: new Uint8Array([DEPOSIT_KIND.RATCHET & 0x0f, marker]),
      tell: DEPOSIT_TELL.MESSAGE,
    }),
  );

const eventOf = (marker: number, seq: number): OpenOutcome => ({
  kind: "event",
  event: {
    type: "message.new",
    eventId: `ev-${marker}`,
    conversationId: "dm-1",
    position: Date.now() * 1024,
    body: {
      type: "dm.close",
      eventId: null,
      conversationId: null,
      fields: null,
      inner: null,
      plaintext: new Uint8Array([marker]),
      suite: 1,
    },
    sender: { userId: BOB, deviceId: BOB_DEVICE },
    depositedMin: NOW_MIN,
    mailboxSeq: seq,
    depositKind: DEPOSIT_KIND.RATCHET,
  },
});

let f: LocalDbFixture;
/** What took a turn, in the order it did: an applied deposit, the cursor's commit, upkeep. */
let order: string[];

function build(arrivals: ArrivalsFirst) {
  const state = new MailboxStateRepository(f.db as never);
  const waiting = new DepositWaitingRepository(f.db as never);
  const server = new FakeMailboxServer(MAILBOX);
  // eslint-disable-next-line prefer-const
  let puller: MailboxPuller;
  const pipeline = new DepositPipeline({
    db: f.db,
    opener: {
      open: async ({ deposit, mailboxSeq }) => eventOf(deposit.body[1], mailboxSeq),
      reverify: async () => {
        throw new Error("nothing was kept opened");
      },
    },
    senderUnknown: () => {
      throw new Error("the sender's roster is held");
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => true,
      readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
    },
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: seqs => puller.readHeld(seqs),
    currentMailbox: async () => (await state.current())?.mailbox_id ?? null,
  });
  puller = new MailboxPuller({
    networkBack: () => undefined,
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "mailbox.register") return { mailbox_id: MAILBOX };
        const answer = server.handle(op, payload);
        if (answer === undefined) throw new Error(`unexpected op ${op}`);
        return answer;
      },
    } as never,
    db: f.db,
    state,
    pipeline,
    waiting,
    peekPublicKey: async () => "peek",
    emitter: { emit: () => undefined },
    arrivals,
    told: {
      before: async () => undefined,
      after: async () => undefined,
      inCommit: async () => void order.push("cursor"),
    },
  });
  for (let m = 1; m <= 8; m += 1) {
    server.deposits.push({
      seq: server.nextSeq,
      blob: depositFrom(m),
      deposited_min: NOW_MIN,
      door_kind: "contact",
    });
  }
  return puller;
}

/** Start-up upkeep: thirty transactions of its own, each a turn on the write connection. */
function upkeep(): Promise<void[]> {
  return Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      f.db.runInTransaction(
        async tx => {
          order.push("upkeep");
          await tx.get(`SELECT ${i} AS n`);
        },
        { origin: "profiles" },
      ),
    ),
  );
}

beforeEach(async () => {
  f = await makeLocalDb();
  order = [];
  registerDmEvent("message.new", { apply: async () => void order.push("applied") });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

describe("the first pull before start-up upkeep", () => {
  it("no upkeep turn is granted between the pull's start and its cursor's commit", async () => {
    const arrivals = new ArrivalsFirst({
      after: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      boundMs: 30_000,
    });
    const puller = build(arrivals);
    await puller.register();
    const pulled = puller.pull("register");
    let ran: Promise<void[]> | null = null;
    // MUTATION: the job kicked without the gate — its turns interleave with the page's.
    arrivals.after(() => {
      ran = upkeep();
    });
    await pulled;
    await new Promise(r => setTimeout(r, 0));
    expect(ran).not.toBeNull();
    await ran;
    expect(order.filter(o => o === "applied")).toHaveLength(8);
    expect(order.filter(o => o === "upkeep")).toHaveLength(30);
    expect(order.indexOf("upkeep")).toBeGreaterThan(order.lastIndexOf("cursor"));
  });
});
