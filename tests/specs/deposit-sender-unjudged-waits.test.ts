/**
 * A deposit from a sender device this device cannot judge YET waits; it is never refused for good.
 *
 * The XR (a contact of c963cde4) received seq 114 from c963cde4's NEW phone. `senderReady` said
 * "ready" (the door read SERVED the phone's bundle), the pairwise opener judged the handshake by the
 * roster held verified (v5, before the phone came in at v6) and answered
 * `initiator-unverified "not in roster v5"`, and the opener mapped every open failure to
 * `refused`: the deposit was acked and lost, while `peerTrust.refresh … rosterVersion 6` ran a
 * moment later.
 *
 * Three facts, three answers:
 *  - the opener: `initiator-unverified` / `-unlisted` are `awaiting-sender` (`directOpenState`,
 *    the one mapping a stored row also reads): the deposit WAITS unopened (`sender-unknown`, its
 *    own name in `why`); `sender-device-revoked` stays a refusal;
 *  - the pipeline files the wait, and the roster's review makes it due (`SENDER_TRUST_REVIEWED`)
 *    so the same deposit is opened again;
 *  - `SenderRosters.isFresh`: a device the read SERVES but whose verified roster does not LIST it
 *    is not "ready" on a read older than the page — the verdict comes from one fact, the roster.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { ENVELOPE_HANDSHAKE, ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  ServedKeysCache,
  makeDepositOpener,
  makeSenderRosters,
} from "@/infrastructure/delivery/deliveryPorts";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type HeldDoor,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { projectRecord } from "@/infrastructure/records/recordProjections";
import type { VerifiedKeys } from "@/infrastructure/delivery/servedRosterVerifier";
import type { PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import { logger } from "@/infrastructure/logger";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const NEW_PHONE = "b".repeat(64);
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);
const TX = { emit: jest.fn() } as never;

/**
 * The server's mailbox the held deposits stay in: a page handed to the pipeline is
 * what the server served, and a retry reads the held ones back from it.
 */
let server: FakeMailboxServer;
const heldDeps = () => ({
  readHeld: async (seqs: readonly number[]) =>
    server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
  currentMailbox: async () => MAILBOX,
});
function pageOf(p: DepositPipeline, deposits: ServedDeposit[]) {
  server.deposits.push(...deposits);
  return p.processPage(MAILBOX, deposits as never);
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("the pairwise opener: a sender not judgeable yet waits, a revoked one is refused", () => {
  function opener(reason: string, detail?: string) {
    const recover = jest.fn(async () => undefined);
    const o = makeDepositOpener({
      selfUserId: "me",
      selfDeviceId: "m1",
      openEnvelope: async () => ({ ok: false as const, reason: reason as never, detail, recover }),
      cache: new ServedKeysCache(),
      heldRosterVersion: async () => 5,
      onRosterBehind: () => undefined,
      afterCommit: () => undefined,
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      clock: { nowMs: () => 0 },
    });
    const dep = {
      deposit: {
        kind: DEPOSIT_KIND.HANDSHAKE,
        senderUserId: BOB,
        senderDeviceId: NEW_PHONE,
        body: new Uint8Array([1]),
        tell: DEPOSIT_TELL.NOTHING,
      },
      mailboxSeq: 114,
      depositedMin: 100,
    };
    return { o, dep };
  }

  it("initiator-unverified waits unopened, with the opener's words", async () => {
    const { o, dep } = opener("initiator-unverified", "ios-b6976: not in roster v5");
    // MUTATION (every open failure `refused`): the deposit is acked and the new phone's grant —
    // or its first message — is lost for good.
    expect(await o.open(dep as never, TX)).toEqual({
      kind: "wait",
      reason: "sender-unverified",
      senderUserId: BOB,
      // The roster it was judged by: a review that reads v5 again does not open it again.
      rosterVersion: 5,
      detail: "ios-b6976: not in roster v5",
    });
  });

  it("initiator-unlisted waits too: a later roster may list the device", async () => {
    const { o, dep } = opener("initiator-unlisted", "x: not in roster v6 (still, after a refresh)");
    expect(await o.open(dep as never, TX)).toMatchObject({
      kind: "wait",
      reason: "sender-unlisted",
    });
  });

  it("a revoked device is a verdict: refused by name, never waited for", async () => {
    const { o, dep } = opener("sender-device-revoked", "x: device-revoked");
    // MUTATION (every `initiator-*`/revoked failure waits): a removed phone's deposits sit for
    // the whole retention and are asked again every ten minutes.
    expect(await o.open(dep as never, TX)).toEqual({
      kind: "refused",
      reason: "open:sender-device-revoked",
      detail: "x: device-revoked",
    });
  });
});

describe("the pipeline files the wait, and the roster's review opens the same deposit again", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    server = new FakeMailboxServer(MAILBOX);
  });

  it("waits under sender-unknown with its own why, then is opened again when made due", async () => {
    const waiting = new DepositWaitingRepository(f.db as never);
    const outcomes: OpenOutcome[] = [
      {
        kind: "wait",
        reason: "sender-unverified",
        senderUserId: BOB,
        detail: "not in roster v5",
      },
      // After the review: the device revoked meanwhile, so the retry's verdict is final.
      { kind: "refused", reason: "open:sender-device-revoked" },
    ];
    const opened: number[] = [];
    const pipeline = new DepositPipeline({
      db: f.db,
      opener: {
        open: async ({ mailboxSeq }) => {
          opened.push(mailboxSeq);
          return outcomes.shift()!;
        },
        reverify: async () => {
          throw new Error("nothing was opened to be reverified");
        },
      },
      senderUnknown: () => {
        throw new Error("the sender's roster is held: it is not unknown");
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
      ...heldDeps(),
    });
    const blob = toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: keys.x25519Pub,
          mlkemPub: keys.mlkemPub,
          deliveryKeysHash: keys.hash,
        },
        kind: DEPOSIT_KIND.HANDSHAKE,
        senderUserId: BOB,
        senderDeviceId: NEW_PHONE,
        body: new Uint8Array([ENVELOPE_HANDSHAKE, 7]),
        tell: DEPOSIT_TELL.NOTHING,
      }),
    );
    expect(
      await pageOf(pipeline, [{ seq: 114, blob, deposited_min: NOW_MIN, door_kind: "contact" }]),
    ).toBe(114);
    const rows = f.raw
      .prepare(`SELECT form, reason, sender_user_id, payload FROM deposits_waiting`)
      .all() as Array<{ form: string; reason: string; sender_user_id: string; payload: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      form: "held",
      reason: "sender-unknown",
      sender_user_id: BOB,
    });
    // Its own fact in `why`: not a sender this device holds no roster of. Nothing of the deposit:
    // it stays on the server.
    expect(JSON.parse(rows[0].payload)).toEqual({
      deposit_kind: DEPOSIT_KIND.HANDSHAKE,
      why: "sender-unverified",
    });

    // The review (`SENDER_TRUST_REVIEWED`) makes it due and asks it again: the same deposit.
    expect(await waiting.makeDueFor(BOB, Date.now())).toBe(1);
    await pipeline.retryWaiting();
    expect(opened).toEqual([114, 114]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
  });

  // A sender whose roster can never be read again (a Forget of an account's only
  // device, its doors closed) leaves its deposits `sender-unverified` for good. They must end in a
  // named state, not in a retry that says itself every pass.
  it("a sender never judgeable again: asked again silently, then ended by name at the retention", async () => {
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    const waiting = new DepositWaitingRepository(f.db as never);
    let opens = 0;
    const pipeline = new DepositPipeline({
      db: f.db,
      opener: {
        open: async () => {
          opens += 1;
          return {
            kind: "wait",
            reason: "sender-unverified",
            senderUserId: BOB,
            rosterVersion: 5,
            detail: "not in roster v5",
          };
        },
        reverify: async () => {
          throw new Error("nothing was opened to be reverified");
        },
      },
      senderUnknown: () => {
        throw new Error("the sender's roster is held: it is not unknown");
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
      ...heldDeps(),
    });
    const blob = toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: keys.x25519Pub,
          mlkemPub: keys.mlkemPub,
          deliveryKeysHash: keys.hash,
        },
        kind: DEPOSIT_KIND.HANDSHAKE,
        senderUserId: BOB,
        senderDeviceId: NEW_PHONE,
        body: new Uint8Array([ENVELOPE_HANDSHAKE, 7]),
        tell: DEPOSIT_TELL.NOTHING,
      }),
    );
    await pageOf(pipeline, [{ seq: 115, blob, deposited_min: NOW_MIN, door_kind: "contact" }]);
    const said = (event: string) =>
      [...info.mock.calls, ...warn.mock.calls].filter(([e]) => e === event).map(([, f]) => f);

    // Asked again pass after pass (the sweep's turn, every `retryEveryMs`): each ask counted,
    // none said — the wait is said when it is first filed.
    for (let pass = 0; pass < 3; pass++) {
      f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
      await pipeline.retryWaiting();
    }
    expect(opens).toBe(4);
    // MUTATION: said at every retry — a sender gone for good logs `mailbox.deposit_waits` every
    //   ten minutes for a month.
    expect(said("mailbox.deposit_waits")).toEqual([
      { seq: 115, reason: "sender-unverified", detail: "not in roster v5" },
    ]);
    expect(f.raw.prepare(`SELECT tries FROM deposits_waiting`).get()).toEqual({ tries: 4 });

    // Past the retention: ended by name, with what it waited for, and released on the server.
    f.raw.prepare(`UPDATE deposits_waiting SET created_ms = 1, next_try_ms = 0`).run();
    await pipeline.retryWaiting();
    // MUTATION: `waitedFor` dropped — the expiry reads as "the sender is unknown", the case the
    //   table files it under, not as the device the roster never listed.
    expect(said("mailbox.deposit_waiting_expired")).toEqual([
      {
        seq: 115,
        reason: "sender-unknown",
        form: "held",
        waitedFor: "sender-unverified",
        why: "deposit-waiting-expired",
      },
    ]);
    expect(opens).toBe(4);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
    expect(f.raw.prepare(`SELECT seq FROM mailbox_releases`).all()).toEqual([{ seq: 115 }]);
    info.mockRestore();
    warn.mockRestore();
  });
});

describe("a new phone's handshake and the messages behind it wait, and open in order", () => {
  let f: LocalDbFixture;
  let waiting: DepositWaitingRepository;
  let journal: number[];
  let opens: number[];
  /** The roster this device holds of BOB, and whether the new phone's session landed here. */
  let held: { version: number; listsPhone: boolean; session: boolean };

  const blobOf = (kind: number, first: number): string =>
    toBase64(
      sealDeposit({
        suite: 1,
        mailboxId: MAILBOX,
        recipient: {
          x25519Pub: keys.x25519Pub,
          mlkemPub: keys.mlkemPub,
          deliveryKeysHash: keys.hash,
        },
        kind,
        senderUserId: BOB,
        senderDeviceId: NEW_PHONE,
        body: new Uint8Array([first, 7]),
        tell: DEPOSIT_TELL.NOTHING,
      }),
    );

  function pipeline(over: Partial<ConstructorParameters<typeof DepositPipeline>[0]> = {}) {
    return new DepositPipeline({
      db: f.db,
      // The pairwise opener as it answers: the handshake is judged by the roster held; a ratchet
      // message rides the session the handshake creates, and no session is `awaiting-session`.
      opener: {
        open: async ({ deposit: d, mailboxSeq, depositedMin }) => {
          opens.push(mailboxSeq);
          if (d.kind === DEPOSIT_KIND.HANDSHAKE) {
            if (!held.listsPhone) {
              return {
                kind: "wait",
                reason: "sender-unverified",
                senderUserId: BOB,
                rosterVersion: held.version,
              };
            }
            held.session = true;
          } else if (!held.session) {
            return { kind: "wait", reason: "awaiting-session", senderUserId: BOB };
          }
          return {
            kind: "event",
            event: {
              type: "message.new",
              eventId: `e${mailboxSeq}`,
              body: {} as never,
              sender: { userId: BOB, deviceId: NEW_PHONE },
              depositedMin,
              mailboxSeq,
              depositKind: d.kind,
            },
          };
        },
        reverify: async () => {
          throw new Error("nothing was opened to be reverified");
        },
      },
      senderUnknown: () => {
        throw new Error("the sender's roster is held: it is not unknown");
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
      ...heldDeps(),
      ...over,
    });
  }

  const waits = () =>
    (
      f.raw
        .prepare(`SELECT mailbox_seq, reason, payload FROM deposits_waiting ORDER BY mailbox_seq`)
        .all() as Array<{ mailbox_seq: number; reason: string; payload: string }>
    ).map(r => ({ seq: r.mailbox_seq, reason: r.reason, why: JSON.parse(r.payload).why }));

  beforeEach(async () => {
    f = await makeLocalDb();
    server = new FakeMailboxServer(MAILBOX);
    waiting = new DepositWaitingRepository(f.db as never);
    journal = [];
    opens = [];
    held = { version: 5, listsPhone: false, session: false };
    resetDeliveryRegistry();
    registerDmEvent("message.new", {
      apply: async e => void journal.push(e.mailboxSeq),
    });
  });
  afterEach(async () => {
    resetDeliveryRegistry();
    await f.close();
  });

  it("the handshake waits for the review, the messages behind it for its session; both open in order", async () => {
    const p = pipeline();
    const page = [
      { seq: 114, blob: blobOf(DEPOSIT_KIND.HANDSHAKE, ENVELOPE_HANDSHAKE) },
      { seq: 115, blob: blobOf(DEPOSIT_KIND.RATCHET, ENVELOPE_RATCHET) },
      { seq: 116, blob: blobOf(DEPOSIT_KIND.RATCHET, ENVELOPE_RATCHET) },
    ].map(d => ({ ...d, deposited_min: NOW_MIN, door_kind: "contact" as const }));
    expect(await pageOf(p, page)).toBe(116);
    // MUTATION (`no-session` refused): 115 and 116 are acked and lost, only 114 waits.
    expect(waits()).toEqual([
      { seq: 114, reason: "sender-unknown", why: "sender-unverified" },
      { seq: 115, reason: "sender-unknown", why: "awaiting-session" },
      { seq: 116, reason: "sender-unknown", why: "awaiting-session" },
    ]);

    // A review that read the SAME roster cannot list the phone: the handshake is not woken.
    // MUTATION (every row of the sender due): the handshake is re-opened for nothing.
    p.senderReviewed(BOB);
    expect(await waiting.makeDueAfterReview(BOB, 5, Date.now())).toBe(2);
    expect(
      f.raw.prepare(`SELECT mailbox_seq FROM deposits_waiting WHERE woken_ms IS NOT NULL`).all(),
    ).toEqual([{ mailbox_seq: 115 }, { mailbox_seq: 116 }]);
    // Asked, they wait again: counted, their wake spent.
    await p.retryWaiting();
    expect(journal).toEqual([]);

    // The roster's review lists the phone (v6): all three are woken, and one pass opens them in
    // mailbox order — the handshake first, its session then opens the two behind it.
    held = { version: 6, listsPhone: true, session: false };
    p.senderReviewed(BOB);
    expect(await waiting.makeDueAfterReview(BOB, 6, Date.now())).toBe(3);
    await p.retryWaiting();
    expect(journal).toEqual([114, 115, 116]);
    expect(waits()).toEqual([]);
  });

  it("a session landing makes due only what waited for a session", async () => {
    const p = pipeline();
    await pageOf(p, [
      {
        seq: 114,
        blob: blobOf(DEPOSIT_KIND.HANDSHAKE, ENVELOPE_HANDSHAKE),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
      {
        seq: 115,
        blob: blobOf(DEPOSIT_KIND.RATCHET, ENVELOPE_RATCHET),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
    ]);
    // MUTATION (the session's wake makes every row due): the unlisted handshake is re-opened by
    // every session a contact lands.
    expect(await waiting.makeSessionWaitsDue(BOB, Date.now())).toBe(1);
  });

  it("a wait filed after a review of its sender began is due at once", async () => {
    const wakes: string[] = [];
    // The review lands while the deposit is being judged (its roster read): its update ran
    // before the wait existed, so it could not make it due.
    const p: DepositPipeline = pipeline({
      wake: () => void wakes.push("wake"),
      rosters: {
        isFresh: async () => {
          p.senderReviewed(BOB);
          return true;
        },
        issuedClosedDoor: async () => false,
        refreshViaHeldDoor: async () => true,
        readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
      },
    });
    await pageOf(p, [
      {
        seq: 114,
        blob: blobOf(DEPOSIT_KIND.HANDSHAKE, ENVELOPE_HANDSHAKE),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
    ]);
    const row = f.raw.prepare(`SELECT woken_ms FROM deposits_waiting`).get() as {
      woken_ms: number | null;
    };
    // MUTATION (no review mark): it waits for the sweep after the review that heals it.
    expect(row.woken_ms).not.toBeNull();
    expect(wakes).toEqual(["wake"]);
  });

  it("no cap: a sender's hundreds held cost one row each, and the next is held too", async () => {
    const p = pipeline();
    const insert = f.raw.prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload,
         sender_user_id, reason, next_try_ms, created_ms)
       VALUES (?, ?, 1, 'held', ?, ?, ?, 'sender-unknown', ?, ?)`,
    );
    const far = Date.now() + 3_600_000;
    for (let i = 0; i < 400; i++) {
      insert.run(`w${i}`, i + 1, MAILBOX, JSON.stringify({ why: "sender-unlisted" }), BOB, far, 1);
    }
    // MUTATION (the old cap with its page stop): 500 stops the page, and every sender behind it.
    expect(
      await pageOf(p, [
        {
          seq: 500,
          blob: blobOf(DEPOSIT_KIND.HANDSHAKE, ENVELOPE_HANDSHAKE),
          deposited_min: NOW_MIN,
          door_kind: "contact",
        },
      ]),
    ).toBe(500);
    expect(
      f.raw.prepare(`SELECT form, mailbox_id FROM deposits_waiting WHERE mailbox_seq = 500`).get(),
    ).toEqual({ form: "held", mailbox_id: MAILBOX });
  });

  it("a retry that still cannot judge a held deposit keeps it held: no release is owed", async () => {
    const p = pipeline();
    await pageOf(p, [
      {
        seq: 2,
        blob: blobOf(DEPOSIT_KIND.RATCHET, ENVELOPE_RATCHET),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
    ]);
    await waiting.makeSessionWaitsDue(BOB, Date.now());
    await p.retryWaiting();
    expect(server.heldReads).toEqual([[2]]);
    // MUTATION (the retry's release kept): the next ack deletes a deposit this device waits on.
    expect(waits().map(w => w.seq)).toEqual([2]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM mailbox_releases`).get()).toEqual({ n: 0 });
    const row = f.raw.prepare(`SELECT payload, tries, woken_ms FROM deposits_waiting`).get() as {
      payload: string;
      tries: number;
      woken_ms: number | null;
    };
    expect(JSON.parse(row.payload)).toMatchObject({ why: "awaiting-session" });
    // Its filing and the retry, each an ask; the wake spent.
    // MUTATION (a re-file counted as a new wait): tries 1 again, the wait reads as never asked.
    expect({ tries: row.tries, woken: row.woken_ms }).toEqual({ tries: 2, woken: null });
  });

  it("a process's first pass asks every wait for a session once: a lost wake strands nothing", async () => {
    await pageOf(pipeline(), [
      {
        seq: 115,
        blob: blobOf(DEPOSIT_KIND.RATCHET, ENVELOPE_RATCHET),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
    ]);
    // The session landed as the app was killed: its wake never ran. A new process.
    held.session = true;
    opens = [];
    await pipeline().retryWaiting();
    // MUTATION (no sweep at the first pass): 115 waits out the retention.
    expect(opens).toEqual([115]);
    expect(journal).toEqual([115]);
  });

  it("a block takes the sender's unjudged waits with it, and only theirs", async () => {
    const p = pipeline();
    await pageOf(p, [
      {
        seq: 114,
        blob: blobOf(DEPOSIT_KIND.HANDSHAKE, ENVELOPE_HANDSHAKE),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
    ]);
    f.raw
      .prepare(
        `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
           payload, sender_user_id, reason, next_try_ms, created_ms)
         VALUES ('other', 9, 1, 'held', ?, '{}', 'someone-else', 'sender-unknown', 1, 1)`,
      )
      .run(MAILBOX);
    await f.db.runInTransaction(tx =>
      projectRecord(
        {
          recordId: "b",
          kind: "block",
          key: BOB,
          version: 1,
          setAt: 1,
          body: { blocked: true } as never,
        },
        "me",
        {} as never,
        tx,
        "laid",
      ),
    );
    // MUTATION (kept on block): a blocked contact's held deposits stay for the retention.
    expect(f.raw.prepare(`SELECT sender_user_id FROM deposits_waiting`).all() as unknown[]).toEqual(
      [{ sender_user_id: "someone-else" }],
    );
    // Released, so the next ack deletes it on the server.
    // MUTATION (deleted here only): the server keeps it, and its sender's flood, for a month.
    expect(f.raw.prepare(`SELECT seq, reason FROM mailbox_releases`).all()).toEqual([
      { seq: 114, reason: "blocked" },
    ]);
  });
});

describe("SenderRosters.isFresh: served is not admitted", () => {
  const door: HeldDoor = { doorId: "d", token: "t", expiresMin: 10, handshake: null };
  const bundle = (deviceId: string): PrekeyBundle =>
    ({ credential: { suite: 1, userId: BOB, deviceId }, signedPrekey: {} }) as never;
  /** The door's answer: both phones served, the verified roster listing `listed` only. */
  const read = (listed: string[]): VerifiedKeys => ({
    userId: BOB,
    rosterVersion: listed.length === 1 ? 5 : 6,
    roster: { rosterVersion: 5, devices: listed.map(deviceId => ({ deviceId })) } as never,
    accountPublicKey: new Uint8Array(32),
    devices: [
      { deviceId: "old", bundle: bundle("old"), mailboxId: "mb-old" },
      { deviceId: NEW_PHONE, bundle: bundle(NEW_PHONE), mailboxId: "mb-new" },
    ],
    verdict: null,
    identityKeyOf: () => null,
  });

  function rig() {
    const clock = { ms: 1_000_000 };
    const served = { keys: read(["old"]) };
    const reads: string[] = [];
    const rosters = makeSenderRosters({
      selfUserId: "me",
      caller: {
        call: async (d: HeldDoor) => {
          reads.push(d.doorId);
          return { user_id: BOB, roster: {}, devices: [] };
        },
      },
      verifier: {
        verifyServedKeys: async () => served.keys,
        isPinned: async () => true,
        acceptCarried: async () => {
          throw new Error("no carried proof here");
        },
      },
      ownKeys: async () => {
        throw new Error("no own read here");
      },
      refreshOwnRoster: async () => undefined,
      cache: new ServedKeysCache(),
      afterRosterVersion: async () => 5,
      introTokenFor: async () => {
        throw new Error("no intro door here");
      },
      introTokenRefused: () => undefined,
      clock: { nowMs: () => clock.ms },
      doors: {
        closeDoorsOfUnlistedIssuers: async () => 0,
        closedDoorToken: async () => false,
        closedDoorIssuers: async () => new Set<string>(),
        contactDoorsFor: async () => [door],
        ownDoor: async () => null,
        awaitsHandover: async () => true,
      },
      closeDoorNow: async () => undefined,
      tokens: {
        callWithToken: async () => {
          throw new Error("no reply door here");
        },
      },
    });
    return { clock, served, reads, rosters };
  }

  it("a served phone the read's roster does not list is read again for a later page", async () => {
    const r = rig();
    await r.rosters.refreshViaHeldDoor(BOB);
    r.clock.ms += 20_000;
    const page = { deviceId: NEW_PHONE, pulledAtMs: r.clock.ms };
    // MUTATION (`return true` for any served device): "ready" on a read whose roster is v5, and
    // the opener judges the phone unverified by a read that could not have seen it.
    expect(await r.rosters.isFresh(BOB, page)).toBe(false);
    // The read after the page: its roster is the newest this device could have — the verdict.
    r.served.keys = read(["old", NEW_PHONE]);
    await r.rosters.refreshViaHeldDoor(BOB);
    expect(await r.rosters.isFresh(BOB, page)).toBe(true);
    expect(r.reads).toEqual(["d", "d"]);
  });

  it("a served phone still unlisted after a read made after the page is left to the opener", async () => {
    const r = rig();
    r.clock.ms += 20_000;
    const page = { deviceId: NEW_PHONE, pulledAtMs: r.clock.ms - 1 };
    await r.rosters.refreshViaHeldDoor(BOB);
    // No second read for the same page: the opener judges, and a "not yet" WAITS (above).
    expect(await r.rosters.isFresh(BOB, page)).toBe(true);
    // A listed, served device is ready at once.
    expect(await r.rosters.isFresh(BOB, { deviceId: "old", pulledAtMs: r.clock.ms + 1 })).toBe(
      true,
    );
    expect(r.reads).toEqual(["d"]);
  });
});
