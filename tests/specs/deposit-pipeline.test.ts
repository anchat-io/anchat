/**
 * A session's refusal in a page of deposits — on real SQLite.
 *
 * Every `RefusalReasonS2` is FINAL: the deposit is settled by name (acked, never held), the
 * page goes on past it, the same deposit is refused the same way when it comes again, no
 * retry is asked of its sender, and its log line says which refusal and whether the peer
 * wrote it (`attributable`: the refusal's `authenticated`, null when the opener did not say).
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import type { RefusalReasonS2 } from "@/data/crypto/v2/ratchetSessionS2";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import {
  retryClassOf,
  SESSION_REFUSALS_S2,
  sessionRefusalOf,
} from "@/core/use-cases/messages/retryClass";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { StackClosedError } from "@/infrastructure/infraLifetime";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { DoorPoolEmptyError } from "@/infrastructure/delivery/doorKeeper";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);

const REASONS = Object.keys(SESSION_REFUSALS_S2) as RefusalReasonS2[];
/** The refusals of a message the peer wrote. */
const PEER_WROTE: ReadonlySet<RefusalReasonS2> = new Set([
  "pq-kind",
  "pq-epoch-ahead",
  "pq-mix-refused",
]);

const blob = toBase64(
  sealDeposit({
    suite: 1,
    mailboxId: MAILBOX,
    recipient: { x25519Pub: keys.x25519Pub, mlkemPub: keys.mlkemPub, deliveryKeysHash: keys.hash },
    kind: DEPOSIT_KIND.RATCHET,
    senderUserId: BOB,
    senderDeviceId: BOB_DEVICE,
    body: new Uint8Array([ENVELOPE_RATCHET, 7]),
    tell: DEPOSIT_TELL.NOTHING,
  }),
);
const served = (seq: number): ServedDeposit =>
  ({ seq, blob, deposited_min: NOW_MIN, door_kind: "contact" }) as ServedDeposit;

let f: LocalDbFixture;
let server: FakeMailboxServer;
let journal: number[];
let warn: jest.SpyInstance;

/** A pipeline whose opener refuses the seqs `refuse` names, and opens every other one. */
function pipeline(refuse: Map<number, OpenOutcome>, opts: { doorsComing?: () => boolean } = {}) {
  return new DepositPipeline({
    doorsComing: opts.doorsComing,
    db: f.db,
    opener: {
      open: async ({ mailboxSeq, depositedMin, deposit }) =>
        refuse.get(mailboxSeq) ?? {
          kind: "event",
          event: {
            type: "message.new",
            eventId: `e${mailboxSeq}`,
            body: {} as never,
            sender: { userId: BOB, deviceId: BOB_DEVICE },
            depositedMin,
            mailboxSeq,
            depositKind: deposit.kind,
          },
        },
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
    waiting: new DepositWaitingRepository(f.db as never),
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
  });
}

function pageOf(p: DepositPipeline, seqs: number[]) {
  const deposits = seqs.map(served);
  server.deposits.push(...deposits);
  return p.processPage(MAILBOX, deposits as never);
}

const waitingRows = () =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get() as { n: number }).n;
const refusedLines = () => warn.mock.calls.filter(([e]) => e === "mailbox.deposit_refused");

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  server = new FakeMailboxServer(MAILBOX);
  journal = [];
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  resetDeliveryRegistry();
  registerDmEvent("message.new", { apply: async e => void journal.push(e.mailboxSeq) });
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

describe("every session refusal is final and never stops a page", () => {
  it("classes all fourteen reasons", () => {
    // The table is a Record over the union: a new reason unclassed fails the type-check.
    expect(REASONS).toHaveLength(14);
  });

  it.each(REASONS)(
    "%s: settled by name, the deposit behind it applied, refused again on redelivery",
    async reason => {
      const authenticated = PEER_WROTE.has(reason);
      const p = pipeline(
        new Map([
          [10, { kind: "refused", reason: "open:ratchet-refused", detail: reason, authenticated }],
        ]),
      );
      // MUTATION (a session refusal "waited" or thrown in `land`): the page stops at 10, the
      // message at 11 is not applied, and a forged header holds every page behind it.
      expect(await pageOf(p, [10, 11])).toBe(11);
      expect(journal).toEqual([11]);
      expect(waitingRows()).toBe(0);
      expect(refusedLines()).toEqual([
        [
          "mailbox.deposit_refused",
          {
            seq: 10,
            reason: "open:ratchet-refused",
            detail: reason,
            session_refusal: reason,
            attributable: authenticated,
          },
        ],
      ]);

      // The same deposit again (a page read again after a kill): the same verdict, settled.
      expect(await pageOf(p, [10])).toBe(10);
      expect(waitingRows()).toBe(0);
      expect(refusedLines()).toHaveLength(2);
    },
  );

  it("a handshake's first message refused under the derived root names the reason too", async () => {
    const p = pipeline(
      new Map([
        [
          10,
          {
            kind: "refused",
            reason: "open:ratchet-refused",
            detail: "under the derived root: pq-kind",
          },
        ],
      ]),
    );
    expect(await pageOf(p, [10])).toBe(10);
    // Absent `authenticated` is unknown, never "not the peer's": null, not false.
    expect(refusedLines()[0][1]).toMatchObject({ session_refusal: "pq-kind", attributable: null });
  });

  it("another refusal carries no session fields", async () => {
    const p = pipeline(
      new Map([[10, { kind: "refused", reason: "open:bad-envelope", detail: "replayed" }]]),
    );
    expect(await pageOf(p, [10])).toBe(10);
    expect(refusedLines()[0][1]).toEqual({
      seq: 10,
      reason: "open:bad-envelope",
      detail: "replayed",
    });
  });
});

describe("a handshake refusal nothing asks the sender about is named", () => {
  it.each([
    ["open:bad-envelope", "handshake suite-below-floor", "suite-below-floor"],
    ["open:bad-envelope", "handshake suite-not-accepted", "suite-not-accepted"],
    ["open:prekey-retired", "signed prekey spk-1 names no session suites", "prekey-retired"],
  ])(
    "%s %s: settled, the page goes on, the log says the sender was not asked",
    async (reason, detail, named) => {
      const p = pipeline(new Map([[10, { kind: "refused", reason, detail }]]));
      expect(await pageOf(p, [10, 11])).toBe(11);
      expect(journal).toEqual([11]);
      // MUTATION (the name dropped): the deposit is acked and the loss is said by nothing.
      expect(refusedLines()[0][1]).toMatchObject({ unasked_handshake_refusal: named });
    },
  );

  it("a tampered envelope is not named as unasked", async () => {
    const p = pipeline(
      new Map([
        [10, { kind: "refused", reason: "open:bad-envelope", detail: "the seal did not open" }],
      ]),
    );
    await pageOf(p, [10]);
    expect(refusedLines()[0][1]).not.toHaveProperty("unasked_handshake_refusal");
  });
});

describe("no retry is asked for a session's refusal", () => {
  it.each(REASONS)("%s: no class, bare or under the derived root", reason => {
    // MUTATION (`ratchet-refused` given the `session` class): a forged refusal asks the
    // sender to start over.
    expect(retryClassOf("ratchet-refused", reason)).toBeNull();
    expect(sessionRefusalOf(reason)).toBe(reason);
    expect(sessionRefusalOf(`under the derived root: ${reason}`)).toBe(reason);
  });

  it("a detail that names no session refusal is none", () => {
    expect(sessionRefusalOf(null)).toBeNull();
    expect(sessionRefusalOf("header-malformed-ish")).toBeNull();
    expect(sessionRefusalOf("toString")).toBeNull();
  });
});

describe("a page the stack's own end cuts", () => {
  /** The applier refuses `at` with `err`; every other deposit lands. */
  function refuseAt(at: number, err: () => Error) {
    resetDeliveryRegistry();
    registerDmEvent("message.new", {
      apply: async e => {
        if (e.mailboxSeq === at) throw err();
        journal.push(e.mailboxSeq);
      },
    });
  }

  it("a seam of the closed stack: the page stops before it, said as a shutdown, never an ERROR", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const info = logger.info as unknown as jest.SpyInstance;
    refuseAt(11, () => new StackClosedError("planeOf"));
    // Settled through 10 only: 11 and 12 are left for the next stack's pull.
    expect(await pageOf(pipeline(new Map()), [10, 11, 12])).toBe(10);
    expect(journal).toEqual([10]);
    // MUTATION (`isStackEnd` not asked): `mailbox.deposit_failed` ERROR at every teardown.
    expect(error.mock.calls.filter(([e]) => e === "mailbox.deposit_failed")).toEqual([]);
    expect(info.mock.calls.filter(([e]) => e === "mailbox.page_ended_by_shutdown")).toEqual([
      [
        "mailbox.page_ended_by_shutdown",
        { seq: 11, error: "planeOf: the stack it belongs to has closed" },
      ],
    ]);
  });

  it("any other fault stops the page as before, an ERROR", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    refuseAt(11, () => new Error("an applier bug"));
    expect(await pageOf(pipeline(new Map()), [10, 11, 12])).toBe(10);
    expect(error.mock.calls.filter(([e]) => e === "mailbox.deposit_failed")).toHaveLength(1);
  });
});

describe("a page that arrives while the account's first doors are minted", () => {
  /** Seq 11 answers with a door of this device's pool, and finds it empty. */
  function takesADoor() {
    resetDeliveryRegistry();
    registerDmEvent("message.new", {
      apply: async e => {
        if (e.mailboxSeq === 11) throw new DoorPoolEmptyError();
        journal.push(e.mailboxSeq);
      },
    });
  }

  it("applies what comes before the deposit that needs a door at once, and stops there by name", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    takesADoor();
    const p = pipeline(new Map(), { doorsComing: () => true });
    // MUTATION: the page waits for the fill — the first message waits for the mint.
    expect(await pageOf(p, [10, 11, 12])).toBe(10);
    expect(journal).toEqual([10]);
    expect(info.mock.calls.filter(([e]) => e === "mailbox.page_waits_for_doors")).toEqual([
      ["mailbox.page_waits_for_doors", { seq: 11 }],
    ]);
    expect(error.mock.calls.filter(([e]) => e === "mailbox.deposit_failed")).toEqual([]);
    // MUTATION: the stop not remembered — the doors' landing pulls nothing again.
    expect(p.takeStoppedForDoors()).toBe(true);
    expect(p.takeStoppedForDoors()).toBe(false);
  });

  it("with no doors coming the stop is the failure it always was", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    takesADoor();
    const p = pipeline(new Map(), { doorsComing: () => false });
    expect(await pageOf(p, [10, 11, 12])).toBe(10);
    expect(error.mock.calls.filter(([e]) => e === "mailbox.deposit_failed")).toHaveLength(1);
    expect(p.takeStoppedForDoors()).toBe(false);
  });

  it("a page with no such deposit asks nothing about the doors", async () => {
    const doorsComing = jest.fn(() => true);
    const p = pipeline(new Map(), { doorsComing });
    expect(await pageOf(p, [10, 11])).toBe(11);
    expect(doorsComing).not.toHaveBeenCalled();
    expect(p.takeStoppedForDoors()).toBe(false);
  });
});
