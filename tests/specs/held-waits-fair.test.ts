/**
 * The held deposits are asked again FAIRLY and within bounds (the selective
 * acknowledgement's reviews: S H1/M1/M2/L1-L4, C M1-M3/L3; the design note's "Asking held
 * deposits again").
 *
 * The sender a held wait names is the deposit's outer HINT, which nothing authenticates. So:
 *  - a flood naming accounts nobody knows is judged from its sender alone, without a read, and
 *    released by name once nothing here can judge it — it never takes a read or a place;
 *  - the woken senders are taken in turn, and the sweep keeps half of every pass: no class of
 *    rows starves another;
 *  - a wait that waited again is not "settled": it asks no further round;
 *  - one held wait per deposit (a page read again after a kill files nothing twice);
 *  - a block or a group's end releases what it can, and a stale retry never takes it back.
 *
 * The REAL pipeline and repositories over SQLite, REAL deposits (`sealDeposit`), the server's
 * mailbox as `mailbox-pull` / `mailbox-ack` answer (`FakeMailboxServer`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { DEPOSITS_WAITING } from "@/config/deliveryTiming";
import {
  DepositWaitingRepository,
  releaseHeldOf,
} from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { armConversationWipe } from "@/data/repositories/conversationWipes";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { FakeMailboxServer } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAROL = "33333333-3333-4333-8333-333333333333";
const DEVICE = "b".repeat(64);
const GROUP = "group-1";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);
const CAPACITY = DEPOSITS_WAITING.heldReadsPerPass * DEPOSITS_WAITING.heldReadBatch;

let f: LocalDbFixture;
let waiting: DepositWaitingRepository;
let server: FakeMailboxServer;
let journal: number[];
/** The deposits whose open answers "wait" (by seq), and how. */
let shut: Map<number, OpenOutcome>;
/** The accounts this device holds a roster of. */
let known: Set<string>;

function blobFrom(sender: string, kind: number = DEPOSIT_KIND.RATCHET): string {
  return toBase64(
    sealDeposit({
      suite: 1,
      mailboxId: MAILBOX,
      recipient: {
        x25519Pub: keys.x25519Pub,
        mlkemPub: keys.mlkemPub,
        deliveryKeysHash: keys.hash,
      },
      kind,
      senderUserId: sender,
      senderDeviceId: DEVICE,
      body: new Uint8Array([kind === DEPOSIT_KIND.HANDSHAKE ? ENVELOPE_HANDSHAKE : 2, 1]),
      tell: DEPOSIT_TELL.NOTHING,
    }),
  );
}

function pipeline(over: Partial<ConstructorParameters<typeof DepositPipeline>[0]> = {}) {
  return new DepositPipeline({
    db: f.db,
    opener: {
      open: async ({ deposit, mailboxSeq, depositedMin }) => {
        const wait = shut.get(mailboxSeq);
        if (wait) return wait;
        return {
          kind: "event",
          event: {
            type: "message.new",
            eventId: `e${mailboxSeq}`,
            body: {} as never,
            sender: { userId: deposit.senderUserId, deviceId: DEVICE },
            depositedMin,
            mailboxSeq,
            depositKind: deposit.kind,
          },
        };
      },
      reverify: async () => {
        throw new Error("nothing opened is kept here");
      },
    },
    senderUnknown: () => undefined,
    rosters: {
      isFresh: async userId => known.has(userId),
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async userId => known.has(userId),
      readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
    },
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async seqs => server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
    ...over,
  });
}

/** A held wait as a filing leaves it, its deposit on the server. */
function holdRow(
  seq: number,
  sender: string,
  over: {
    why?: string;
    reason?: string;
    woken?: number | null;
    next?: number;
    tries?: number;
    unknownAsks?: number;
    created?: number;
    payload?: Record<string, unknown>;
  } = {},
): void {
  server.deposits.push({
    seq,
    // A wait judged from its sender alone is never read: its bytes need not be real.
    blob: over.why === "no-roster" || over.why === "roster-rate-limited" ? "x" : blobFrom(sender),
    deposited_min: NOW_MIN,
    door_kind: "contact",
  });
  f.raw
    .prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload,
         sender_user_id, reason, next_try_ms, created_ms, woken_ms, tries, unknown_asks)
       VALUES (?, ?, ?, 'held', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `w${seq}`,
      seq,
      NOW_MIN,
      MAILBOX,
      JSON.stringify({
        deposit_kind: DEPOSIT_KIND.RATCHET,
        why: over.why ?? "awaiting-session",
        ...over.payload,
      }),
      sender,
      over.reason ?? "sender-unknown",
      over.next ?? 0,
      over.created ?? Date.now(),
      over.woken ?? null,
      over.tries ?? 1,
      over.unknownAsks ?? 0,
    );
}

const readSeqs = () => server.heldReads.flat();
/** A well-formed account id for the n-th stranger. */
const uid = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const heldSeqs = () =>
  (
    f.raw.prepare(`SELECT mailbox_seq FROM deposits_waiting ORDER BY mailbox_seq`).all() as Array<{
      mailbox_seq: number;
    }>
  ).map(r => r.mailbox_seq);
const releases = () =>
  f.raw.prepare(`SELECT seq, reason FROM mailbox_releases ORDER BY seq`).all() as Array<{
    seq: number;
    reason: string;
  }>;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
beforeEach(async () => {
  f = await makeLocalDb();
  waiting = new DepositWaitingRepository(f.db as never);
  server = new FakeMailboxServer(MAILBOX);
  journal = [];
  shut = new Map();
  known = new Set([BOB, CAROL]);
  resetDeliveryRegistry();
  registerDmEvent("message.new", { apply: async e => void journal.push(e.mailboxSeq) });
});
afterEach(async () => {
  resetDeliveryRegistry();
  await f.close();
});

describe("no class of held waits starves another", () => {
  it("a flood naming accounts nobody knows takes no read and no place: the legitimate wait opens in the first pass", async () => {
    // 2000 deposits whose hints name random accounts, never asked, at the head of the mailbox.
    for (let i = 1; i <= 2000; i++) {
      holdRow(i, uid(i), { why: "no-roster", tries: 1, next: 0 });
    }
    // Bob's message behind a session, asked many times already, its wake lost.
    holdRow(5000, BOB, { tries: 40, next: 0 });
    await pipeline().retryWaiting();
    // MUTATION: the no-roster waits read like the rest (no `prejudgeDue` lane) — the 64 reads go to
    //   the flood, and Bob's message waits behind 2000 rows for days.
    expect(readSeqs()).toEqual([5000]);
    expect(journal).toEqual([5000]);
    // The flood was asked without a read, counted, and put behind: a bounded number a pass (the
    // pass that opened Bob's message asked one more round).
    const asked = f.raw
      .prepare(`SELECT COUNT(*) AS n FROM deposits_waiting WHERE tries = 2`)
      .get() as { n: number };
    expect(asked.n % DEPOSITS_WAITING.prejudgePerPass).toBe(0);
    expect(asked.n).toBeGreaterThan(0);
    expect(asked.n).toBeLessThan(2000);
  });

  it("only an account this device has no record of, asked while connected over a day, is given up", async () => {
    const warn = jest.spyOn(logger, "warn");
    const day = DEPOSITS_WAITING.unknownSenderGiveUpAfterMs;
    const asks = DEPOSITS_WAITING.unknownSenderGiveUpAsks;
    const old = Date.now() - day - 1;
    // A stranger: no record of any kind. One more connected ask gives it up.
    holdRow(1, uid(1), { why: "no-roster", tries: 9, unknownAsks: asks - 1, created: old });
    // Asked as often, but younger than a day: a co-member the group may still reach.
    holdRow(2, uid(2), {
      why: "no-roster",
      tries: 9,
      unknownAsks: asks + 5,
      created: Date.now() - day / 2,
    });
    // A day old, but its sender's door out of reads: a known sender, never given up.
    holdRow(3, uid(3), { why: "roster-rate-limited", tries: 50, created: Date.now() - 2 * day });
    // A contact back after a week with only expired doors: no roster fresh, no open door.
    holdRow(4, uid(4), { why: "no-roster", tries: 30, unknownAsks: asks + 5, created: old });
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES (?, 'dm-4', 1, 'active', 1)`,
      )
      .run(uid(4));
    // A co-member of a private group whose first deposit (a sender key) came before its door.
    holdRow(5, uid(5), { why: "no-roster", tries: 30, unknownAsks: asks + 5, created: old });
    f.raw
      .prepare(
        `INSERT INTO group_log_membership (conversation_id, rev, membership_hash, members)
         VALUES ('g-5', 1, 'h', ?)`,
      )
      .run(JSON.stringify(["me", uid(5)]));
    known = new Set();
    const p = pipeline({
      rosters: {
        isFresh: async () => false,
        issuedClosedDoor: async () => false,
        refreshViaHeldDoor: async userId => {
          if (userId === uid(3)) {
            throw new RpcError({ code: "RATE_LIMITED", message: "door_keys", retryable: true });
          }
          return false;
        },
        readReplyDoor: async () => ({ userId: BOB, rosterCurrent: true }),
      },
    });
    p.serverAnswered();
    await p.retryWaiting();
    // MUTATION: never released — the flood stays on the server for the retention.
    // MUTATION: released on "no fresh keys and no open door" — the contact (4) and the co-member
    //   (5) lose their messages, the renewed doors among them.
    // MUTATION: released on age alone — a co-member offline overnight loses its messages (2).
    expect(heldSeqs()).toEqual([2, 3, 4, 5]);
    expect(releases()).toEqual([{ seq: 1, reason: "unjudgeable" }]);
    expect(warn).toHaveBeenCalledWith("mailbox.held_unjudgeable", { seq: 1, asks });
    // A known sender's asks never count toward it.
    const counted = f.raw
      .prepare(`SELECT mailbox_seq, unknown_asks FROM deposits_waiting WHERE mailbox_seq IN (4, 5)`)
      .all();
    expect(counted).toEqual([
      { mailbox_seq: 4, unknown_asks: asks + 5 },
      { mailbox_seq: 5, unknown_asks: asks + 5 },
    ]);
    expect(readSeqs()).toEqual([]);
    warn.mockRestore();
  });

  it("an ask made offline never counts toward giving a wait up", async () => {
    const day = DEPOSITS_WAITING.unknownSenderGiveUpAfterMs;
    const asks = DEPOSITS_WAITING.unknownSenderGiveUpAsks;
    holdRow(1, uid(1), {
      why: "no-roster",
      tries: 1,
      unknownAsks: asks - 1,
      created: Date.now() - 2 * day,
    });
    known = new Set();
    // The ten-minute timer with no network: no page pulled, no held read answered for an hour.
    let clock = Date.now();
    const p = pipeline({ now: () => clock });
    p.serverAnswered();
    clock += 60 * 60 * 1000;
    for (let i = 0; i < 5; i++) {
      f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
      await p.retryWaiting();
    }
    // MUTATION: every ask counted — a co-member's deposit pulled before a day offline is given up
    //   by the app opening twice with no network.
    expect(heldSeqs()).toEqual([1]);
    expect(f.raw.prepare(`SELECT tries, unknown_asks FROM deposits_waiting`).get()).toEqual({
      tries: 6,
      unknown_asks: asks - 1,
    });
  });

  it("one sender's woken backlog never keeps another's woken waits behind it: the senders take turns", async () => {
    // Carol's 500 woken first, then Bob's two.
    for (let i = 1; i <= 500; i++) {
      holdRow(i, CAROL, { woken: 1_000 + i, next: Date.now() + 3_600_000 });
      shut.set(i, { kind: "wait", reason: "awaiting-session", senderUserId: CAROL });
    }
    holdRow(900, BOB, { woken: 9_000, next: Date.now() + 3_600_000 });
    holdRow(901, BOB, { woken: 9_001, next: Date.now() + 3_600_000 });
    await pipeline().retryWaiting();
    // MUTATION: the woken taken by `woken_ms` alone — Carol's 500 fill every pass for eight
    //   passes, and Bob's two wait behind them.
    const firstPass = server.heldReads.slice(0, DEPOSITS_WAITING.heldReadsPerPass).flat();
    expect(firstPass).toEqual(expect.arrayContaining([900, 901]));
    expect(journal).toEqual([900, 901]);
  });

  it("the sweep keeps half of every pass: a wait whose event was lost is read under a flood of woken ones", async () => {
    // 400 woken waits of 400 accounts (turns cannot help), and one wait no event will wake.
    for (let i = 1; i <= 400; i++) {
      holdRow(i, uid(10_000 + i), { woken: 1_000, next: Date.now() + 3_600_000 });
      known.add(uid(10_000 + i));
      shut.set(i, { kind: "wait", reason: "awaiting-session", senderUserId: uid(10_000 + i) });
    }
    // Judged unverified by a roster a review will replace — a review that never came.
    holdRow(7000, BOB, { why: "sender-unverified", next: 0, tries: 9 });
    await pipeline().retryWaiting();
    // MUTATION: the woken lane filled to the whole pass first — the swept wait is never read
    //   while anything is woken, and a lost event strands it for the retention.
    expect(journal).toEqual([7000]);
    // In the first pass, among its 64.
    const firstPass = server.heldReads.slice(0, DEPOSITS_WAITING.heldReadsPerPass).flat();
    expect(firstPass).toHaveLength(CAPACITY);
    expect(firstPass).toContain(7000);
  });
});

describe("a wait that waited again is not settled", () => {
  it("a group's backlog whose key never comes is read once a pass, and asks no further round", async () => {
    for (let i = 1; i <= 100; i++) {
      holdRow(i, BOB, {
        reason: "group-key-pending",
        why: "awaiting-key",
        woken: 1_000,
        payload: { group_id: GROUP },
      });
      shut.set(i, { kind: "wait", reason: "awaiting-key", senderUserId: BOB, groupId: GROUP });
    }
    await pipeline().retryWaiting();
    // MUTATION: a re-wait counted as settled — the pass asks round after round: 100 downloads
    //   (7 reads) now, and again at every timer pass for a month.
    expect(server.heldReads).toHaveLength(DEPOSITS_WAITING.heldReadsPerPass);
    expect(heldSeqs()).toHaveLength(100);
    // Asked: counted, the wake spent, the release taken back by the re-file.
    const asked = f.raw
      .prepare(`SELECT COUNT(*) AS n FROM deposits_waiting WHERE tries = 2 AND woken_ms IS NULL`)
      .get() as { n: number };
    expect(asked.n).toBe(CAPACITY);
    expect(releases()).toEqual([]);
  });

  it("leaving the group releases its waits for a key or an admission, and only those", async () => {
    holdRow(1, BOB, {
      reason: "group-key-pending",
      why: "awaiting-key",
      payload: { group_id: GROUP },
    });
    holdRow(2, BOB, {
      reason: "group-member-pending",
      why: "member-pending",
      payload: { group_id: GROUP },
    });
    holdRow(3, BOB, {
      reason: "group-key-pending",
      why: "awaiting-key",
      payload: { group_id: "another-group" },
    });
    holdRow(4, BOB);
    await f.db.runInTransaction(tx =>
      armConversationWipe(tx, {
        conversationId: GROUP,
        userId: "me",
        reason: "left" as never,
        markSelfLeft: false,
      }),
    );
    // MUTATION: kept — the group left behind is re-read by the sweep for a month.
    expect(heldSeqs()).toEqual([3, 4]);
    expect(releases()).toEqual([
      { seq: 1, reason: "group-left" },
      { seq: 2, reason: "group-left" },
    ]);
  });
});

describe("one held wait per deposit", () => {
  it("a page read again after a kill files nothing twice, and the deposit is never read 'gone'", async () => {
    const error = jest.spyOn(logger, "error");
    shut.set(70, { kind: "wait", reason: "awaiting-session", senderUserId: BOB });
    const page = [{ seq: 70, blob: blobFrom(BOB), deposited_min: NOW_MIN, door_kind: "contact" }];
    server.deposits.push(...(page as never[]));
    const p = pipeline();
    await p.processPage(MAILBOX, page as never);
    // Killed before the cursor's commit: the same page again, settled as the first was.
    // MUTATION: the filing not idempotent — the second filing fails and stops the page there.
    expect(await p.processPage(MAILBOX, page as never)).toBe(70);
    // MUTATION: a second held wait for the seq — one settles and releases the deposit, the other
    //   then reads it missing and logs the contract break.
    expect(heldSeqs()).toEqual([70]);
    shut.clear();
    await waiting.makeSessionWaitsDue(BOB, Date.now());
    await p.retryWaiting();
    expect(journal).toEqual([70]);
    // The release deletes it on the server; nothing else asks for it.
    server.handle("mailbox.ack", {
      mailbox_id: MAILBOX,
      after_seq: 70,
      through_seq: 70,
      held: [],
      release: [70],
    });
    await waiting.makeSessionWaitsDue(BOB, Date.now());
    await p.retryWaiting();
    expect(error).not.toHaveBeenCalledWith("mailbox.held_deposit_gone", expect.anything());
    error.mockRestore();
  });
});

describe("a block releases what it can, and nothing takes it back", () => {
  const block = (who: string) =>
    f.raw
      .prepare(
        `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at, server_seq)
         VALUES ('me', ?, '2026-11-19T00:00:00.000Z', 1)`,
      )
      .run(who);

  it("a blocked sender's deposit that arrives after the block is not held: its window deletes it", async () => {
    block(BOB);
    known = new Set();
    const page = [{ seq: 5, blob: blobFrom(BOB), deposited_min: NOW_MIN, door_kind: "contact" }];
    // MUTATION: filed held — the blocked sender's deposit stays on the server for the retention.
    expect(await pipeline().processPage(MAILBOX, page as never)).toBe(5);
    expect(heldSeqs()).toEqual([]);
  });

  it("a retry that read its queue before a purge released the row never files it again", async () => {
    holdRow(9, BOB, { woken: 1_000 });
    shut.set(9, { kind: "wait", reason: "awaiting-session", senderUserId: BOB });
    const p = pipeline({
      readHeld: async seqs => {
        // The account's purge lands between this pass's read of its queue and the open.
        await f.db.runInTransaction(tx => releaseHeldOf(tx, BOB, "all", "purged", 1));
        return server.handle("mailbox.pull", { seqs: [...seqs] }) as never;
      },
    });
    await p.retryWaiting();
    // MUTATION: no re-check in the retry's transaction — the stale row is filed again and takes
    //   the purge's release back: the deposit stays on the server for a month.
    expect(heldSeqs()).toEqual([]);
    expect(releases()).toEqual([{ seq: 9, reason: "purged" }]);
  });
});

describe("one read that fails for good costs only its own rows", () => {
  it("the other reads of the pass go on, and the failed rows go behind the rest", async () => {
    for (let i = 1; i <= 32; i++) holdRow(i, BOB, { woken: 1_000 });
    let first = true;
    const p = pipeline({
      readHeld: async seqs => {
        if (first) {
          first = false;
          throw new RpcError({
            code: "VALIDATION_FAILED",
            message: "seqs_ahead",
            retryable: false,
          });
        }
        return server.handle("mailbox.pull", { seqs: [...seqs] }) as never;
      },
    });
    await p.retryWaiting();
    // MUTATION: the pass's reads ended at the first failure — the same first read fails every
    //   pass, and no held deposit is ever read again.
    expect(journal).toEqual(Array.from({ length: 16 }, (_, i) => 17 + i));
    const back = f.raw
      .prepare(`SELECT COUNT(*) AS n FROM deposits_waiting WHERE tries = 2 AND woken_ms IS NULL`)
      .get() as { n: number };
    expect(back.n).toBe(16);
  });
});

describe("a read never names one sender's deposits alone", () => {
  it("a read of one sender's woken waits is filled with other held waits", async () => {
    holdRow(1, BOB, { woken: 1_000 });
    holdRow(2, BOB, { woken: 1_000 });
    for (let i = 10; i < 30; i++) {
      holdRow(i, uid(10_000 + i), { why: "sender-unverified", next: Date.now() + 3_600_000 });
      known.add(uid(10_000 + i));
      shut.set(i, { kind: "wait", reason: "sender-unverified", senderUserId: uid(10_000 + i) });
    }
    await pipeline().retryWaiting();
    // MUTATION: no cover — the read names Bob's two seqs alone, right after his roster's review.
    expect(server.heldReads).toEqual([[1, 2, ...Array.from({ length: 14 }, (_, i) => 10 + i)]]);
    expect(journal).toEqual([1, 2]);
  });
});

/** Many held waits at once, filed straight into the table: `n` rows under `sender` from `seq`. */
function bulkHold(sender: string, from: number, n: number, createdMs: number): void {
  const ins = f.raw.prepare(
    `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload,
       sender_user_id, reason, next_try_ms, created_ms, woken_ms, tries, unknown_asks)
     VALUES (?, ?, ?, 'held', ?, ?, ?, 'sender-unknown', ?, ?, NULL, 1, 0)`,
  );
  const payload = JSON.stringify({ deposit_kind: DEPOSIT_KIND.RATCHET, why: "awaiting-session" });
  f.raw.exec("BEGIN");
  for (let i = 0; i < n; i++) {
    ins.run(
      `b${from + i}`,
      from + i,
      NOW_MIN,
      MAILBOX,
      payload,
      sender,
      Date.now() + 3_600_000,
      createdMs + i,
    );
  }
  f.raw.exec("COMMIT");
}
/** This device holds a record of `userId` (a profile row): `accountOnRecord` says yes. */
const onRecord = (userId: string) =>
  f.raw
    .prepare(`INSERT INTO users (user_id, created_at, updated_at) VALUES (?, 't', 't')`)
    .run(userId);
const heldOf = (sender: string) =>
  (
    f.raw
      .prepare(`SELECT COUNT(*) AS n FROM deposits_waiting WHERE sender_user_id = ?`)
      .get(sender) as { n: number }
  ).n;
/** One held filing through the repository, as the pipeline files one. */
const file = (seq: number, sender: string, createdMs = Date.now()) =>
  f.db.runInTransaction(tx =>
    waiting.insert(tx, {
      wait_id: `n${seq}`,
      mailbox_seq: seq,
      deposited_min: NOW_MIN,
      form: "held",
      mailbox_id: MAILBOX,
      payload: JSON.stringify({ deposit_kind: DEPOSIT_KIND.RATCHET, why: "awaiting-session" }),
      sender_user_id: sender,
      reason: "sender-unknown",
      next_try_ms: Date.now() + 3_600_000,
      created_ms: createdMs,
    }),
  );

describe("the device bounds what it holds, per hinted sender and in all", () => {
  it("a flood under one name is released oldest first, by name, and never touches another sender's waits", async () => {
    const warn = jest.spyOn(logger, "warn");
    const MALLORY_AS = uid(77);
    // Bob's three real waits, the oldest of all.
    for (const seq of [1, 2, 3]) holdRow(seq, BOB, { created: 1_000 + seq });
    bulkHold(MALLORY_AS, 100, DEPOSITS_WAITING.heldPerSender, 10_000);
    expect(await file(50_000, MALLORY_AS)).toBe("filed");
    // MUTATION: no per-sender bound — the flood grows until the server refuses everyone.
    expect(heldOf(MALLORY_AS)).toBe(DEPOSITS_WAITING.heldPerSender);
    // The flood's own oldest went, by name; Bob's older waits stand.
    expect(releases()).toEqual([{ seq: 100, reason: "held-cap" }]);
    expect(heldOf(BOB)).toBe(3);
    expect(warn).toHaveBeenCalledWith("mailbox.held_cap_released", { why: "sender", count: 1 });
    warn.mockRestore();
  });

  it("the per-hint bound sits below a door's server bound", () => {
    const go = readFileSync(
      join(__dirname, "..", "..", "serverless", "oramahost", "mailboxbudget.go"),
      "utf8",
    );
    const doorMax = Number(/DoorStoredMax\s*=\s*([\d_]+)/.exec(go)![1].replace(/_/g, ""));
    // MUTATION: `heldPerSender` = `DoorStoredMax` — a present device holding one sender's unjudged
    //   deposits leaves that sender's door full, and the deposits that would settle them are
    //   refused MAILBOX_FULL.
    expect(DEPOSITS_WAITING.heldPerSender).toBeLessThanOrEqual(doorMax / 2);
    expect(DEPOSITS_WAITING.heldTotal).toBeGreaterThan(DEPOSITS_WAITING.heldPerSender);
  });

  it("past the total under a flood of many unknown names, a known sender's waits never go", async () => {
    const warn = jest.spyOn(logger, "warn");
    onRecord(BOB);
    // Bob's three real waits, the oldest of all: the largest hint once every flood name holds one.
    for (const seq of [1, 2, 3]) holdRow(seq, BOB, { created: 1_000 + seq });
    // The total filled by one-wait hints naming accounts nobody here knows.
    const ins = f.raw.prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload,
         sender_user_id, reason, next_try_ms, created_ms, woken_ms, tries, unknown_asks)
       VALUES (?, ?, ?, 'held', ?, '{}', ?, 'sender-unknown', ?, ?, NULL, 1, 0)`,
    );
    f.raw.exec("BEGIN");
    for (let i = 0; i < DEPOSITS_WAITING.heldTotal - 3; i++) {
      ins.run(
        `u${i}`,
        10 + i,
        NOW_MIN,
        MAILBOX,
        uid(100_000 + i),
        Date.now() + 3_600_000,
        5_000 + i,
      );
    }
    f.raw.exec("COMMIT");
    expect(await file(900_000, uid(999_999))).toBe("filed");
    expect(await file(900_001, uid(999_998))).toBe("filed");
    // MUTATION: the hint holding the most whatever its record — Bob's oldest two go.
    expect(heldOf(BOB)).toBe(3);
    // The unknown class paid, oldest first.
    expect(releases()).toEqual([
      { seq: 10, reason: "held-cap" },
      { seq: 11, reason: "held-cap" },
    ]);
    expect(warn).toHaveBeenCalledWith("mailbox.held_cap_released", {
      why: "total-unknown",
      count: 1,
    });
    warn.mockRestore();
  });

  it("an unknown name under one hint pays for itself before older unknown names", async () => {
    bulkHold(uid(5), 1, 10, 1_000);
    bulkHold(uid(6), 100, DEPOSITS_WAITING.heldTotal - 10, 2_000);
    expect(await file(990_000, uid(7))).toBe("filed");
    // MUTATION: the oldest unknown wait whatever its hint — the older, smaller hint pays for the
    //   flood under one name.
    expect(heldOf(uid(5))).toBe(10);
    expect(releases()).toEqual([{ seq: 100, reason: "held-cap" }]);
  });

  it("a total held by known senders only: a new unknown filing is not kept, and no known wait goes", async () => {
    const per = DEPOSITS_WAITING.heldPerSender;
    const known = Array.from({ length: DEPOSITS_WAITING.heldTotal / per }, (_, i) => uid(60 + i));
    known.forEach((who, i) => {
      onRecord(who);
      bulkHold(who, 100_000 * (i + 1), per, 1_000 + i);
    });
    // MUTATION: an unknown filing makes room by evicting — a known sender's oldest wait goes.
    expect(await file(990_000, uid(999))).toBe("capped");
    known.forEach(who => expect(heldOf(who)).toBe(per));
    expect(heldOf(uid(999))).toBe(0);
    // Its window's ack deletes it; the release is said and kept like any other.
    expect(releases()).toEqual([{ seq: 990_000, reason: "held-cap" }]);
  });

  it("past the total, among known senders only, the hint holding the most lets go, never a smaller one", async () => {
    const per = DEPOSITS_WAITING.heldPerSender;
    // Four hints just under their own bound, Bob's real waits making up the total.
    const floods = Array.from({ length: DEPOSITS_WAITING.heldTotal / per }, (_, i) => uid(81 + i));
    floods.forEach((who, i) => bulkHold(who, 100_000 * (i + 1), per - 100 - i, 50_000));
    const bobs = DEPOSITS_WAITING.heldTotal - floods.reduce((n, _, i) => n + per - 100 - i, 0);
    bulkHold(BOB, 900_000, bobs, 1);
    for (const who of [...floods, BOB, CAROL]) onRecord(who);
    expect(await file(990_000, CAROL)).toBe("filed");
    // MUTATION: past the total, the oldest wait of ANY hint released — Bob's, filed first, go.
    expect(heldOf(BOB)).toBe(bobs);
    expect(heldOf(CAROL)).toBe(1);
    expect(heldOf(uid(81))).toBe(per - 100 - 1);
    expect(releases()).toEqual([{ seq: 100_000, reason: "held-cap" }]);
  });
});

describe("within a sender's turn, the least asked lead", () => {
  it("rows filed under a borrowed name and asked again sink behind that name's real rows", async () => {
    // 200 rows under Bob's name, filed first, each asked and waited again five times.
    for (let i = 1; i <= 200; i++) {
      holdRow(i, BOB, { woken: 1_000, tries: 5, next: Date.now() + 3_600_000 });
      shut.set(i, { kind: "wait", reason: "awaiting-session", senderUserId: BOB });
    }
    // Bob's real two, from his new phone, after them.
    holdRow(500, BOB, { woken: 2_000, next: Date.now() + 3_600_000 });
    holdRow(501, BOB, { woken: 2_000, next: Date.now() + 3_600_000 });
    await pipeline().retryWaiting();
    // MUTATION: by position within the sender — the first pass reads seqs 1-64 and the real two
    //   wait 200/64 passes behind rows that will never open.
    expect(journal).toEqual([500, 501]);
  });
});

describe("releases are set statements", () => {
  /** `tx` with its statements counted. */
  const counted = <T>(run: (tx: never) => Promise<T>) =>
    f.db.runInTransaction(async tx => {
      let n = 0;
      const t = {
        get: tx.get.bind(tx),
        getAll: tx.getAll.bind(tx),
        emit: tx.emit.bind(tx),
        execute: (sql: string, args?: never) => {
          n++;
          return tx.execute(sql, args);
        },
      };
      const out = await run(t as never);
      return { out, n };
    });

  it("a block of a flooding sender releases every unjudged wait in two statements, and nothing else", async () => {
    bulkHold(BOB, 1, 20_000, 1);
    holdRow(30_001, BOB, {
      reason: "group-key-pending",
      why: "awaiting-key",
      payload: { group_id: GROUP },
    });
    holdRow(30_002, CAROL);
    const { out, n } = await counted(tx => releaseHeldOf(tx, BOB, "unjudged", "blocked", 5));
    // MUTATION: a DELETE and an INSERT per row — 40,000 statements on the write lane, past its bound.
    expect(n).toBe(2);
    expect(out).toBe(20_000);
    // The group's wait is the group's; Carol's is hers.
    expect(heldSeqs()).toEqual([30_001, 30_002]);
    const r = f.raw
      .prepare(
        `SELECT COUNT(*) AS n, MIN(seq) AS lo, MAX(seq) AS hi FROM mailbox_releases WHERE reason = 'blocked'`,
      )
      .get();
    expect(r).toEqual({ n: 20_000, lo: 1, hi: 20_000 });
  });

  it("the expiry releases the held, removes the opened, and keeps the young", async () => {
    holdRow(1, BOB, { created: 10 });
    holdRow(2, CAROL, { created: 10 });
    holdRow(3, BOB, { created: Date.now() });
    f.raw
      .prepare(
        `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload,
           sender_user_id, reason, next_try_ms, created_ms)
         VALUES ('o4', 4, ?, 'opened', NULL, '{}', ?, 'roster-ahead', 0, 10)`,
      )
      .run(NOW_MIN, BOB);
    const { out, n } = await counted(tx => waiting.expire(tx, 1_000, 7));
    expect(out.map(r => r.mailbox_seq).sort()).toEqual([1, 2, 4]);
    expect(n).toBe(3);
    expect(heldSeqs()).toEqual([3]);
    // MUTATION: the opened row released — an ack names a seq the server deleted with its window.
    expect(releases()).toEqual([
      { seq: 1, reason: "expired" },
      { seq: 2, reason: "expired" },
    ]);
  });
});

describe("a handshake's signed prekey is read only when it waits", () => {
  it("one that opens at once reads nothing; one held is named after its filing", async () => {
    const read = jest.fn(async () => "spk-7");
    const p = pipeline({ handshakeSignedPrekey: read });
    const page = [
      {
        seq: 1,
        blob: blobFrom(BOB, DEPOSIT_KIND.HANDSHAKE),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
      {
        seq: 2,
        blob: blobFrom(BOB, DEPOSIT_KIND.HANDSHAKE),
        deposited_min: NOW_MIN,
        door_kind: "contact",
      },
    ];
    shut.set(2, { kind: "wait", reason: "sender-unverified", senderUserId: BOB, rosterVersion: 3 });
    expect(await p.processPage(MAILBOX, page as never)).toBe(2);
    // MUTATION: read before every handshake's open — a wrap-key read, a keygen and an open more for
    //   each handshake that opens at once.
    expect(read).toHaveBeenCalledTimes(1);
    expect(journal).toEqual([1]);
    const held = f.raw
      .prepare(`SELECT json_extract(payload, '$.spk') AS spk FROM deposits_waiting`)
      .all();
    expect(held).toEqual([{ spk: "spk-7" }]);
    expect(await waiting.heldSignedPrekeys([DEPOSIT_KIND.HANDSHAKE])).toEqual({
      names: new Set(["spk-7"]),
      unknown: 0,
    });
  });
});
