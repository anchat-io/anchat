/**
 * The door a deposit came through reaches its applier: the
 * server's word (`mailbox.pull`'s `door_kind`), never the sender's, set on the opened event by
 * the pipeline — on a page, and on a plaintext kept and judged again later (its waiting row
 * keeps the kind in its payload). A row kept before the field names none: absent, never a kind.
 *
 * The REAL pipeline and repositories over SQLite; the opener and the applier are scripted.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  introHandshakeBody,
  sealDeposit,
  type DoorKind,
} from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);

/** A first contact (0x05): the kind a request comes as, through an intro or a QR door. */
const blob = toBase64(
  sealDeposit({
    suite: 1,
    mailboxId: MAILBOX,
    recipient: { x25519Pub: keys.x25519Pub, mlkemPub: keys.mlkemPub, deliveryKeysHash: keys.hash },
    kind: DEPOSIT_KIND.INTRO_HANDSHAKE,
    senderUserId: BOB,
    senderDeviceId: BOB_DEVICE,
    body: introHandshakeBody("door.token", new Uint8Array([4, 7])),
    tell: DEPOSIT_TELL.NOTHING,
  }),
);
const served = (seq: number, door: DoorKind): ServedDeposit =>
  ({ seq, blob, deposited_min: NOW_MIN, door_kind: door }) as ServedDeposit;

let f: LocalDbFixture;
let server: FakeMailboxServer;
/** The door kind each applied request carried, by seq (`null`: absent). */
let seen: Map<number, DoorKind | null>;
/** What the opener answers: an event, or a plaintext kept for its sender first. */
let keepFirst: boolean;
/** How each first contact's reply door was read (`SenderRosters.readReplyDoor`). */
let replyReads: Array<{ cls: string; door: string }>;
/** Whether the reply door's chain is judged current; what each applied request carried. */
let replyCurrent: boolean;
let carriedCurrent: Map<number, boolean | undefined>;

const eventOf = (seq: number): OpenOutcome => ({
  kind: "event",
  event: {
    type: "dm.request",
    eventId: `e${seq}`,
    body: {} as never,
    sender: { userId: BOB, deviceId: BOB_DEVICE },
    depositedMin: NOW_MIN,
    mailboxSeq: seq,
    depositKind: DEPOSIT_KIND.INTRO_HANDSHAKE,
  },
});

function pipeline() {
  return new DepositPipeline({
    db: f.db,
    opener: {
      open: async ({ mailboxSeq }) =>
        keepFirst
          ? {
              kind: "keep",
              reason: "roster-ahead",
              senderUserId: BOB,
              senderDeviceId: BOB_DEVICE,
              sealedPlaintext: `kept:${mailboxSeq}`,
            }
          : eventOf(mailboxSeq),
      reverify: async ({ mailboxSeq }) => eventOf(mailboxSeq),
    },
    senderUnknown: () => {
      throw new Error("the sender's roster is held");
    },
    rosters: {
      isFresh: async () => true,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => true,
      readReplyDoor: async (_token, how) => {
        replyReads.push(how);
        return { userId: BOB, rosterCurrent: replyCurrent };
      },
    },
    waiting: new DepositWaitingRepository(f.db as never),
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
  });
}

function pageOf(p: DepositPipeline, deposits: ServedDeposit[]) {
  server.deposits.push(...deposits);
  return p.processPage(MAILBOX, deposits as never);
}

const keptPayload = (seq: number) =>
  JSON.parse(
    (
      f.raw.prepare(`SELECT payload FROM deposits_waiting WHERE mailbox_seq = ?`).get(seq) as {
        payload: string;
      }
    ).payload,
  ) as Record<string, unknown>;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  server = new FakeMailboxServer(MAILBOX);
  seen = new Map();
  keepFirst = false;
  replyReads = [];
  replyCurrent = true;
  carriedCurrent = new Map();
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  resetDeliveryRegistry();
  registerDmEvent("dm.request", {
    apply: async e => {
      seen.set(e.mailboxSeq, e.doorKind ?? null);
      carriedCurrent.set(e.mailboxSeq, e.replyRosterCurrent);
    },
  });
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

describe("a first contact's reply door is read for whoever waits on it", () => {
  it("through this account's friend code the person showing it waits; through the intro door nobody does", async () => {
    await pageOf(pipeline(), [served(1, "qr"), served(2, "intro")]);
    // MUTATION: always background — the friend code's answer waits behind every other read.
    expect(replyReads).toEqual([
      { cls: "interactive", door: "carried" },
      { cls: "background", door: "carried" },
    ]);
  });
});

describe("whether the reply door's chain was current reaches the applier", () => {
  it.each([true, false])(
    "kept for its sender first (current: %s): the same answer re-landed in this process and after a restart",
    async current => {
      replyCurrent = current;
      keepFirst = true;
      const p = pipeline();
      await pageOf(p, [served(40, "qr"), served(41, "qr")]);
      // MUTATION: not kept in the payload — the friend is never verified once its roster arrives.
      expect(keptPayload(40).reply_roster_current).toBe(current ? true : undefined);
      // Seq 40 re-landed by the same pipeline; seq 41 by a new one, as after a restart.
      replyCurrent = !current;
      f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0 WHERE mailbox_seq = 40`).run();
      await p.retryWaiting();
      f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0 WHERE mailbox_seq = 41`).run();
      await pipeline().retryWaiting();
      // MUTATION: taken in the event case alone — the same process vouches, a restart does not.
      expect(carriedCurrent.get(40)).toBe(current ? true : undefined);
      expect(carriedCurrent.get(41)).toBe(current ? true : undefined);
    },
  );

  it("carried when the read judged it current, absent when it did not", async () => {
    await pageOf(pipeline(), [served(1, "qr")]);
    replyCurrent = false;
    await pageOf(pipeline(), [served(2, "qr")]);
    // MUTATION: not carried — the showing side vouches for a scanner over any chain.
    expect(carriedCurrent.get(1)).toBe(true);
    expect(carriedCurrent.get(2)).toBeUndefined();
  });
});

describe("the door a deposit came through reaches its applier", () => {
  it("on a page: a QR door's request says qr, an intro door's says intro", async () => {
    const p = pipeline();
    // MUTATION (`doorKind` not set in `land`): both read absent, and every friend QR's request
    //   is judged by the contact rule.
    expect(await pageOf(p, [served(10, "qr"), served(11, "intro")])).toBe(11);
    expect(seen).toEqual(
      new Map<number, DoorKind | null>([
        [10, "qr"],
        [11, "intro"],
      ]),
    );
  });

  it("kept for its sender first: the kind is kept with it and carried when it is applied", async () => {
    keepFirst = true;
    const p = pipeline();
    await pageOf(p, [served(20, "qr")]);
    expect(seen.size).toBe(0);
    // MUTATION (not kept in the payload): the kept request lands later as if through an intro door.
    expect(keptPayload(20).door_kind).toBe("qr");
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    await p.retryWaiting();
    expect(seen.get(20)).toBe("qr");
  });

  it("a plaintext kept before the field names no door: absent, never a kind", async () => {
    keepFirst = true;
    const p = pipeline();
    await pageOf(p, [served(30, "qr")]);
    // A row as an older build kept it.
    const payload = keptPayload(30);
    delete payload.door_kind;
    f.raw
      .prepare(`UPDATE deposits_waiting SET payload = ?, next_try_ms = 0 WHERE mailbox_seq = 30`)
      .run(JSON.stringify(payload));
    await p.retryWaiting();
    // MUTATION (absent read as "qr" or "contact"): a request of unknown door is exempted.
    expect(seen.get(30)).toBeNull();
  });
});
