/**
 * What a sender-key rotation and a group send cost the write connection.
 *
 * The REAL scheduler, job and outbox repositories and LocalDb over SQLite; the seams (planner,
 * doors, targets, sealer, the door socket) scripted as in `group-fanout-bounds.test.ts`. Every
 * call that takes a turn on the write lane (`runInTransaction`, `execute`, `getFresh`,
 * `getAllFresh`) is counted at the db handle the code under test holds.
 *
 * Two facts the ticket's analysis mixed up, measured apart:
 *   - a ROTATION is one outbox row per recipient device (`queueSenderKeyDistribution`), each a
 *     pairwise seal (a session step) — its cost is write TURNS per copy, the seal's transaction
 *     and the turns around it, ~20 rows of a flusher pass at once;
 *   - a group CONTENT send is ONE row with a job per device — its cost was the post-seal re-read
 *     of every job of the row, blobs included, after every copy: quadratic in the devices.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { SEAL_BATCH } from "@/config/deliveryTiming";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { DepositScheduler } from "@/infrastructure/delivery/DepositScheduler";
import {
  registerDeliveryOp,
  resetDeliveryRegistry,
  type DeliveryDevice,
  type HeldDoor,
} from "@/infrastructure/delivery/interfaces";
import type { Tx } from "@/infrastructure/db";
import { type HeldWrapKey, withWrapKeyHeld } from "@/data/crypto/v2/secretStore";
import type { OutboxRow } from "@/infrastructure/sync/types";

const ME = "11111111-1111-4111-8111-111111111111";
const user = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const mailbox = (n: number) => n.toString(16).padStart(32, "0");
const DEVICES_PER = 5;
/** A flusher pass starts its selected delivery rows at once (`startDelivery`, not awaited). */
const PASS = 20;
/** A sealed copy's size on the row (a pairwise deposit is a few KiB). */
const BLOB_BYTES = 2048;

let f: LocalDbFixture;

interface Meter {
  turns: number;
  transactions: number;
  /** Rows answered by the fresh "every job of the row" read (`ofOutbox`). */
  jobRowsReread: number;
  /** The sealed bytes those rows carried. */
  jobBlobBytesReread: number;
  /** Deposits answered, per device. */
  deposited: string[];
  /** `door.keys` reads (each one a one-time prekey claim when the seal starts a session). */
  targetReads: number;
  /** For each seal, the transaction it ran in (the BEGIN count when it ran). */
  sealTx: number[];
  /** Seals that failed by script (rolled back). */
  failSeal: Set<string>;
  /** The wrap key each seal was handed by its turn, and the holds the turns took. */
  sealHeld: Array<HeldWrapKey | undefined>;
  holds: HeldWrapKey[];
  /** Held before a device's `door.keys` read answers, when set. */
  targetGate?: (deviceId: string) => Promise<void>;
  /** Run inside the transaction before a statement, when set (a write that takes its time). */
  beforeStatement?: (sql: string) => Promise<void>;
}

/** The LocalDb as the code under test sees it, every write-lane turn counted. */
function metered(m: Meter) {
  const db = f.db;
  return {
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => {
      m.turns += 1;
      m.transactions += 1;
      const before = m.beforeStatement;
      if (!before) return db.runInTransaction(fn);
      return db.runInTransaction(tx =>
        fn({
          ...tx,
          get: async (sql, args) => (await before(sql), tx.get(sql, args)),
          getAll: async (sql, args) => (await before(sql), tx.getAll(sql, args)),
          execute: async (sql, args) => (await before(sql), tx.execute(sql, args)),
          emit: (topic, payload) => tx.emit(topic, payload),
        }),
      );
    },
    execute: (sql: string, args?: readonly unknown[]) => {
      m.turns += 1;
      return db.execute(sql, args as never);
    },
    getFresh: <T>(sql: string, args?: readonly unknown[]) => {
      m.turns += 1;
      return db.getFresh<T>(sql, args as never);
    },
    getAllFresh: async <T>(sql: string, args?: readonly unknown[]) => {
      m.turns += 1;
      const rows = await db.getAllFresh<T>(sql, args as never);
      if (sql.startsWith("SELECT * FROM deposit_jobs WHERE outbox_id")) {
        m.jobRowsReread += rows.length;
        for (const r of rows as Array<{ blob: string | null }>) {
          m.jobBlobBytesReread += r.blob?.length ?? 0;
        }
      }
      return rows;
    },
    get: <T>(sql: string, args?: readonly unknown[]) => db.get<T>(sql, args as never),
    getAll: <T>(sql: string, args?: readonly unknown[]) => db.getAll<T>(sql, args as never),
  };
}

const door = (id: string): HeldDoor => ({
  doorId: id,
  token: `${id}.mac`,
  expiresMin: 99_999_999,
  handshake: null,
});

const devicesOf = (u: string): DeliveryDevice[] =>
  Array.from({ length: DEVICES_PER }, (_, i) => ({
    deviceId: `${u.slice(-6)}-${i}`,
    mailboxId: mailbox(parseInt(u.slice(-6), 16) * 10 + i),
  }));

function build(
  m: Meter,
  db: ReturnType<typeof metered>,
  /** The stack's wrap-key hold (`withWrapKeyHeld`); absent, as in the specs above. */
  hold?: boolean,
): {
  scheduler: DepositScheduler;
  outbox: OutboxRepository;
  jobs: DepositJobRepository;
} {
  const outbox = new OutboxRepository(db as never, ME);
  const jobs = new DepositJobRepository(db as never);
  const scheduler = new DepositScheduler({
    db: db as never,
    ...(hold
      ? {
          holdWrapKey: <T>(work: (held: HeldWrapKey) => Promise<T>) =>
            withWrapKeyHeld("seal-root", held => {
              m.holds.push(held);
              return work(held);
            }),
        }
      : {}),
    outbox,
    jobs,
    doors: {
      openDoorFor: async userId => door(`door-${userId}`),
      ownDoor: async () => door("own"),
      markClosed: async () => undefined,
      awaitsHandover: async () => false,
      requestDoorGone: async () => false,
      handedDoorStands: async () => true,
      markHandedSealed: async () => undefined,
      statedDoorsFor: async () => [],
      ownRosterDevices: async () => null,
      replenishOwnDoors: async () => undefined,
    },
    targets: {
      devicesOf: async userId => (userId === ME ? [] : devicesOf(userId)),
      targetOf: async (userId, deviceId) => {
        // The network read of `door.keys`: a real async boundary, as the socket's answer is.
        await new Promise(r => setImmediate(r));
        if (m.targetGate) await m.targetGate(deviceId);
        m.targetReads += 1;
        const d = devicesOf(userId).find(x => x.deviceId === deviceId)!;
        return {
          userId,
          deviceId,
          credentialSuite: 1,
          deliveryX25519Pub: new Uint8Array(32),
          deliveryMlkemPub: new Uint8Array(1184),
          deliveryKeysHash: new Uint8Array(32),
          mailboxId: (d as { mailboxId: string }).mailboxId,
          prekeyBundle: {} as never,
        };
      },
    },
    sealer: {
      // A session step in the seal's transaction (the ratchet state the sealer saves), then the
      // copy. A scripted failure throws AFTER its step: only a rollback takes the step back.
      sealDepositFor: async (tx, _body, target, _self, _how, held) => {
        m.sealHeld.push(held);
        m.sealTx.push(f.executed.filter(s => s === "BEGIN").length);
        await tx.execute(
          `INSERT INTO test_session_steps (device_id, steps) VALUES (?, 1)
             ON CONFLICT(device_id) DO UPDATE SET steps = steps + 1`,
          [target.deviceId],
        );
        if (m.failSeal.has(target.deviceId)) throw new Error("scripted seal failure");
        return {
          blob: new Uint8Array(BLOB_BYTES).fill(7),
          kind: DEPOSIT_KIND.RATCHET,
          sessionId: `s-${target.deviceId}`,
          raiseAnchor: async () => undefined,
        };
      },
      needsOneTimePrekey: async () => false,
      holdsUnansweredSession: async () => false,
      refusalOf: () => null,
      rosterProofFor: async () => null,
    },
    groupSealer: {
      wrap: async () => {
        m.sealTx.push(f.executed.filter(s => s === "BEGIN").length);
        return { blob: new Uint8Array(BLOB_BYTES).fill(9), kind: DEPOSIT_KIND.GROUP };
      },
    },
    selfSealContext: async () => ({
      deviceSigningKey: new Uint8Array(64),
      ownRosterVersion: 1,
      serverNowMs: Date.now(),
    }),
    vanished: { vanished: async () => "vanished" as const },
    introTokens: {
      take: async () => {
        throw new Error("no intro token for a pair door");
      },
      landed: () => undefined,
      refused: () => undefined,
    },
    addressed: { record: async () => undefined },
    pool: {
      call: async (_door, _op, payload) => {
        await new Promise(r => setImmediate(r));
        m.deposited.push(String((payload as { mailbox_id: string }).mailbox_id));
        return { deduped: false };
      },
      pauseLane: () => undefined,
    },
    ownSeal: {
      seal: async bytes => Buffer.from(bytes).toString("base64"),
      open: async sealed => new Uint8Array(Buffer.from(sealed, "base64")),
    },
    selfUserId: ME,
    selfDeviceId: async () => "me-this",
    maxAttempts: 3,
    backoffMs: [0, 0, 0],
    kick: () => {},
    uniform: () => 0,
  });
  return { scheduler, outbox, jobs };
}

function newMeter(): Meter {
  return {
    turns: 0,
    transactions: 0,
    jobRowsReread: 0,
    jobBlobBytesReread: 0,
    deposited: [],
    targetReads: 0,
    sealTx: [],
    failSeal: new Set(),
    sealHeld: [],
    holds: [],
  };
}

function seat(members: readonly string[]): void {
  for (const u of members) {
    f.raw
      .prepare(
        `INSERT OR IGNORE INTO conversation_participants
           (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, 'c1', ?, 'ACCEPTED', '2026-11-22T10:00:00.000Z')`,
      )
      .run(`p-${u}`, u);
  }
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "debug").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw.exec(
    `CREATE TABLE test_session_steps (device_id TEXT PRIMARY KEY, steps INTEGER NOT NULL)`,
  );
  // A rotation's rows: one per recipient device, its device named on the row.
  registerDeliveryOp("grp.control", {
    plan: async (row: OutboxRow) => {
      const p = JSON.parse(row.payload) as { peer: string; device: string };
      return {
        event: {
          type: "group.sender-key",
          eventId: `e-${p.device}`,
          conversationId: "c1",
          body: new Uint8Array([1, 2, 3]),
        },
        peers: [p.peer],
        ownCopy: false,
        toDevice: { userId: p.peer, deviceId: p.device },
      };
    },
    onPeerJobsSettled: async () => undefined,
    recipients: async () => [],
  } as never);
  // A group content send: one row, every member's devices.
  registerDeliveryOp("grp.send", {
    plan: async (row: OutboxRow) => {
      const p = JSON.parse(row.payload) as { peers: string[] };
      return {
        event: {
          type: "group.message.new",
          eventId: "m1:v1",
          conversationId: "c1",
          body: new Uint8Array([0x7b, 9]),
        },
        peers: p.peers,
        ownCopy: false,
        position: 1,
      };
    },
    onPeerJobsSettled: async () => undefined,
    recipients: async () => [],
  } as never);
});
afterEach(async () => {
  resetDeliveryRegistry();
  await f.close();
});

async function queueRotation(
  outbox: OutboxRepository,
  members: readonly string[],
): Promise<OutboxRow[]> {
  const ids: string[] = [];
  await f.db.runInTransaction(async tx => {
    for (const u of members) {
      for (const d of devicesOf(u)) {
        const { outbox_id } = await outbox.enqueue(tx, {
          op: "grp.control",
          idempotency_key: `dist:${d.deviceId}`,
          payload: { peer: u, device: d.deviceId },
          conversation_id: "c1",
        });
        ids.push(outbox_id);
      }
    }
  });
  const rows: OutboxRow[] = [];
  for (const id of ids) {
    await outbox.claimForStart(id);
    rows.push((await outbox.findById(id)) as OutboxRow);
  }
  return rows;
}

/** The flusher's way: each pass starts its rows at once and the next pass follows. */
async function runInPasses(scheduler: DepositScheduler, rows: OutboxRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += PASS) {
    await Promise.all(rows.slice(i, i + PASS).map(r => scheduler.run(r)));
  }
}

async function rotate(memberCount: number, m: Meter) {
  const members = Array.from({ length: memberCount }, (_, i) => user(i + 2));
  seat(members);
  const db = metered(m);
  const { scheduler, outbox, jobs } = build(m, db);
  const rows = await queueRotation(outbox, members);
  m.turns = 0;
  m.transactions = 0;
  await runInPasses(scheduler, rows);
  await scheduler.stop();
  return { rows, jobs, outbox, scheduler, members, db };
}

const steps = () =>
  (
    f.raw.prepare(`SELECT COALESCE(SUM(steps), 0) AS n FROM test_session_steps`).get() as {
      n: number;
    }
  ).n;
const states = () =>
  f.raw.prepare(`SELECT state, COUNT(*) AS n FROM deposit_jobs GROUP BY state`).all() as Array<{
    state: string;
    n: number;
  }>;
const synced = () =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'SYNCED'`).get() as { n: number })
    .n;

describe("a seal's turn holds the wrap key", () => {
  it("every pairwise seal is handed the key its turn read, one read per turn", async () => {
    const m = newMeter();
    const members = Array.from({ length: 6 }, (_, i) => user(i + 2));
    seat(members);
    const { scheduler, outbox } = build(m, metered(m), true);
    const rows = await queueRotation(outbox, members);
    await runInPasses(scheduler, rows);
    await scheduler.stop();
    expect(m.sealHeld).toHaveLength(members.length * DEVICES_PER);
    // MUTATION (the seal's write not asking for the key): handed none — each seal reads the
    //   Keychain inside the turn.
    expect(m.sealHeld.every(h => h !== undefined && m.holds.includes(h))).toBe(true);
    expect(m.holds.length).toBeLessThan(m.sealHeld.length);
    expect(m.holds.every(h => !h.held())).toBe(true);
  }, 60_000);
});

describe("a seal on its way when a key-less write's turn begins", () => {
  it("joins that turn and is handed the key the turn read before it began", async () => {
    const m = newMeter();
    const members = [user(2)];
    seat(members);
    const [first, late] = devicesOf(members[0]);
    let releaseLate!: () => void;
    const lateRead = new Promise<void>(r => (releaseLate = r));
    let lateSealed = false;
    // The late copy's `door.keys` read answers only once the first copy's deposit is being
    // marked: its seal is queued while that turn runs.
    m.targetGate = async deviceId => {
      if (deviceId === late.deviceId) await lateRead;
    };
    m.beforeStatement = async sql => {
      if (!sql.startsWith("UPDATE deposit_jobs SET state = 'DEPOSITED'") || lateSealed) return;
      lateSealed = true;
      releaseLate();
      for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    };
    const { scheduler, outbox } = build(m, metered(m), true);
    const rows = (await queueRotation(outbox, members)).filter(r =>
      [first.deviceId, late.deviceId].includes(JSON.parse(r.payload).device),
    );
    await Promise.all(rows.map(r => scheduler.run(r)));
    await scheduler.stop();
    expect(lateSealed).toBe(true);
    expect(m.sealHeld).toHaveLength(2);
    // MUTATION (the seal step not said to be coming): the deposit's turn holds no key, and the
    //   late seal joins it key-less — its session read from the Keychain inside the turn.
    expect(m.sealHeld.every(h => h !== undefined && m.holds.includes(h))).toBe(true);
  }, 60_000);
});

describe("a sender-key rotation's seals share bounded transactions", () => {
  it.each([10, 51])(
    "%i members x 5 devices: every copy sealed once, in far fewer transactions than copies",
    async memberCount => {
      const m = newMeter();
      const { rows } = await rotate(memberCount, m);
      const copies = memberCount * DEVICES_PER;
      const sealTransactions = new Set(m.sealTx).size;
      process.stdout.write(
        `[seal write turns] rotation ${copies} copies: ${m.turns} write turns ` +
          `(${(m.turns / copies).toFixed(2)}/copy), ${m.transactions} transactions, ` +
          `${sealTransactions} seal transactions, ${m.jobRowsReread} job rows re-read\n`,
      );
      expect(rows).toHaveLength(copies);
      // Every copy landed once and every row settled (its jobs go with it).
      expect(m.deposited).toHaveLength(copies);
      expect(new Set(m.deposited).size).toBe(copies);
      expect(synced()).toBe(copies);
      // Every session stepped exactly once: nothing sealed twice, nothing lost.
      expect(steps()).toBe(copies);
      expect(m.sealTx).toHaveLength(copies);
      // MUTATION: one transaction per seal (the batch's bound 1) — as many as the copies.
      expect(sealTransactions).toBeLessThanOrEqual(Math.ceil(copies / 4));
      // No transaction holds more seals than the bound.
      const perTx = new Map<number, number>();
      for (const t of m.sealTx) perTx.set(t, (perTx.get(t) ?? 0) + 1);
      expect(Math.max(...perTx.values())).toBeLessThanOrEqual(SEAL_BATCH.maxWrites);
    },
    60_000,
  );

  it("one failing seal rolls back its own step alone; the batch's other seals commit", async () => {
    const m = newMeter();
    const members = Array.from({ length: 8 }, (_, i) => user(i + 2));
    // One device of the third member fails every seal.
    const bad = devicesOf(members[2])[1].deviceId;
    m.failSeal.add(bad);
    seat(members);
    const db = metered(m);
    const { scheduler, outbox } = build(m, db);
    const rows = await queueRotation(outbox, members);
    await runInPasses(scheduler, rows);
    await scheduler.stop();
    const copies = members.length * DEVICES_PER;
    // Every other copy landed and settled; the bad one is out of attempts, never sealed.
    expect(m.deposited).toHaveLength(copies - 1);
    expect(synced()).toBe(copies - 1);
    const badRow = f.raw
      .prepare(`SELECT state, blob FROM deposit_jobs WHERE recipient_device = ?`)
      .get(bad) as { state: string; blob: string | null };
    expect(badRow.state).toBe("PLANNED");
    expect(badRow.blob).toBeNull();
    // MUTATION: no savepoint per seal — the failed seal's step commits with its neighbours.
    const badSteps = f.raw
      .prepare(`SELECT steps FROM test_session_steps WHERE device_id = ?`)
      .get(bad) as { steps: number } | undefined;
    expect(badSteps).toBeUndefined();
    expect(steps()).toBe(copies - 1);
  }, 60_000);

  it("a kill before the batch commits leaves every copy PLANNED and unstepped; the next run completes it once", async () => {
    const members = Array.from({ length: 6 }, (_, i) => user(i + 2));
    seat(members);
    const m = newMeter();
    const real = metered(m);
    let killing = true;
    // The process dies after the seals ran and before COMMIT: the transaction never lands.
    const dying = {
      ...real,
      runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) =>
        real.runInTransaction(async tx => {
          const r = await fn(tx);
          const sealed = await tx.getAll<{ n: number }>(
            `SELECT COUNT(*) AS n FROM deposit_jobs WHERE state = 'SEALED'`,
          );
          if (killing && sealed[0].n > 0) throw new Error("killed before COMMIT");
          return r;
        }),
    };
    const first = build(m, dying);
    const rows = await queueRotation(first.outbox, members);
    await Promise.all(rows.map(r => first.scheduler.run(r)));
    await first.scheduler.stop();
    // Nothing half-sealed was kept: no job SEALED or DEPOSITED, no session stepped.
    expect(steps()).toBe(0);
    expect(states().find(s => s.state === "SEALED" || s.state === "DEPOSITED")).toBeUndefined();
    // The failed turns were the database's, not the copies': no attempt spent on a job or a row.
    // MUTATION: a failed turn charged to its seals (`seal_failed`, an attempt each).
    const spent = f.raw
      .prepare(
        `SELECT (SELECT COALESCE(MAX(attempts), 0) FROM deposit_jobs) AS jobs,
                (SELECT COALESCE(MAX(attempts), 0) FROM outbox) AS rows`,
      )
      .get() as { jobs: number; rows: number };
    expect(spent).toEqual({ jobs: 0, rows: 0 });
    // The next run (the boot, or the next pass) seals and delivers each copy exactly once.
    killing = false;
    const next = build(m, real);
    const again: OutboxRow[] = [];
    for (const r of rows) {
      await f.db.execute(
        `UPDATE outbox SET status = 'PENDING', next_attempt_at = NULL WHERE outbox_id = ?`,
        [r.outbox_id],
      );
      await next.outbox.claimForStart(r.outbox_id);
      again.push((await next.outbox.findById(r.outbox_id)) as OutboxRow);
    }
    await Promise.all(again.map(r => next.scheduler.run(r)));
    await next.scheduler.stop();
    expect(m.deposited).toHaveLength(members.length * DEVICES_PER);
    expect(synced()).toBe(members.length * DEVICES_PER);
    expect(steps()).toBe(members.length * DEVICES_PER);
  }, 60_000);
});

describe("a seal whose turn failed runs again on the target it read", () => {
  it("one refused COMMIT: every copy still lands in the same run, one door.keys read each", async () => {
    const members = Array.from({ length: 6 }, (_, i) => user(i + 2));
    seat(members);
    const m = newMeter();
    const real = metered(m);
    let refusals = 1;
    const once = {
      ...real,
      runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) =>
        real.runInTransaction(async tx => {
          const r = await fn(tx);
          const sealed = await tx.getAll<{ n: number }>(
            `SELECT COUNT(*) AS n FROM deposit_jobs WHERE state = 'SEALED'`,
          );
          if (refusals > 0 && sealed[0].n > 0) {
            refusals -= 1;
            throw new Error("database is locked");
          }
          return r;
        }),
    };
    const { scheduler, outbox } = build(m, once);
    const rows = await queueRotation(outbox, members);
    await Promise.all(rows.map(r => scheduler.run(r)));
    await scheduler.stop();
    const copies = members.length * DEVICES_PER;
    expect(refusals).toBe(0);
    expect(synced()).toBe(copies);
    expect(steps()).toBe(copies);
    // MUTATION: `turnRetries: 0` — the copies of the failed turn wait their row out and read
    //   their target (and claim a prekey) again.
    expect(m.targetReads).toBe(copies);
  }, 60_000);
});

describe("a group send re-reads no job row per copy", () => {
  it.each([10, 51])(
    "%i members x 5 devices: the rows read stay linear in the copies, never quadratic",
    async memberCount => {
      const m = newMeter();
      const members = Array.from({ length: memberCount }, (_, i) => user(i + 2));
      seat(members);
      const db = metered(m);
      const { scheduler, outbox } = build(m, db);
      const { outbox_id } = await f.db.runInTransaction(tx =>
        outbox.enqueue(tx, {
          op: "grp.send",
          idempotency_key: "m1",
          payload: { peers: members, message_id: "m1", conversation_id: "c1" },
          conversation_id: "c1",
        }),
      );
      await outbox.claimForStart(outbox_id);
      const row = (await outbox.findById(outbox_id)) as OutboxRow;
      m.turns = 0;
      m.jobRowsReread = 0;
      await scheduler.run(row);
      await scheduler.stop();
      const copies = memberCount * DEVICES_PER;
      process.stdout.write(
        `[seal write turns] group send ${copies} copies: ${m.turns} write turns, ` +
          `${m.transactions} transactions, ${m.jobRowsReread} job rows re-read ` +
          `(${(m.jobBlobBytesReread / 1e6).toFixed(1)} MB of sealed copies)\n`,
      );
      expect(m.deposited).toHaveLength(copies);
      expect(synced()).toBe(1);
      // MUTATION: the post-seal `ofOutbox(…, "fresh")` back — ~copies² / 2 rows (32k at 255).
      expect(m.jobRowsReread).toBeLessThanOrEqual(copies * 6);
      // A landed copy keeps no ciphertext, so the row's later reads carry none of it.
      // MUTATION: `markDeposited` keeps the blob — every round's read carries every landed copy.
      expect(m.jobBlobBytesReread).toBeLessThanOrEqual(copies * BLOB_BYTES);
    },
    60_000,
  );
});

describe("DeliveryWriteBatch: the shared turn's own rules", () => {
  const { DeliveryWriteBatch } = jest.requireActual<
    typeof import("@/infrastructure/delivery/deliveryWriteBatch")
  >("@/infrastructure/delivery/deliveryWriteBatch");

  beforeEach(() => {
    f.raw.exec(`CREATE TABLE test_writes (n INTEGER PRIMARY KEY)`);
  });
  const written = () =>
    (f.raw.prepare(`SELECT n FROM test_writes ORDER BY n`).all() as Array<{ n: number }>).map(
      r => r.n,
    );

  it("takes no write into a turn past its hold: the next turn takes it", async () => {
    let clock = 0;
    const turns: number[] = [];
    const db = {
      runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) =>
        f.db.runInTransaction(async tx => {
          turns.push(0);
          return fn(tx);
        }),
    };
    const batch = new DeliveryWriteBatch(db, { maxWrites: 100, holdMs: 50 }, () => clock);
    // Each write takes 30 ms of the turn's clock: two fit under 50 ms, the third waits.
    const writes = Array.from({ length: 5 }, (_, n) =>
      batch.run(async tx => {
        clock += 30;
        await tx.execute(`INSERT INTO test_writes (n) VALUES (?)`, [n]);
        turns[turns.length - 1] += 1;
      }),
    );
    await Promise.all(writes);
    expect(written()).toEqual([0, 1, 2, 3, 4]);
    // MUTATION: no hold bound — one turn of five.
    expect(turns).toEqual([2, 2, 1]);
  });

  it("answers a write only after its turn committed, and hands on its events only if kept", async () => {
    const batch = new DeliveryWriteBatch(f.db);
    const heard: string[] = [];
    f.emitter.on("test_kept" as never, () => void heard.push("kept"));
    f.emitter.on("test_lost" as never, () => void heard.push("lost"));
    const commitsAtAnswer: number[] = [];
    const ok = batch.run(async tx => {
      await tx.execute(`INSERT INTO test_writes (n) VALUES (1)`);
      tx.emit("test_kept" as never);
    });
    const bad = batch.run(async tx => {
      await tx.execute(`INSERT INTO test_writes (n) VALUES (2)`);
      tx.emit("test_lost" as never);
      throw new Error("refused");
    });
    await ok.then(() => commitsAtAnswer.push(f.executed.filter(s => s === "COMMIT").length));
    await expect(bad).rejects.toThrow("refused");
    expect(commitsAtAnswer[0]).toBeGreaterThanOrEqual(1);
    expect(written()).toEqual([1]);
    await new Promise(r => setImmediate(r));
    // MUTATION: the write's events emitted on the turn's tx directly — a rolled-back write announces.
    expect(heard).toEqual(["kept"]);
  });

  it("a turn whose BEGIN is refused fails the writes waiting, once, never a spinning flush", async () => {
    let begins = 0;
    const db = {
      runInTransaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        begins += 1;
        // Past a few refusals the database answers again, so a spinning flush ends (and fails
        // the count below) instead of hanging the suite.
        if (begins > 3) {
          return fn({
            get: async () => null,
            getAll: async () => [],
            execute: async () => ({ rowsAffected: 0 }),
            emit: () => undefined,
          });
        }
        throw new Error("cannot start a transaction within a transaction");
      },
    };
    const batch = new DeliveryWriteBatch(db);
    const a = batch.run(async () => 1);
    const b = batch.run(async () => 2);
    await expect(a).rejects.toThrow("cannot start");
    await expect(b).rejects.toThrow("cannot start");
    expect(begins).toBe(1);
  });
});

describe("DeliveryWriteBatch: a turn that fails settles every write it took", () => {
  const { DeliveryWriteBatch, WriteTurnFailedError } = jest.requireActual<
    typeof import("@/infrastructure/delivery/deliveryWriteBatch")
  >("@/infrastructure/delivery/deliveryWriteBatch");
  /** Settled within `ms`, or "unsettled": a write left awaiting for ever fails here, not hangs. */
  const settledWithin = (p: Promise<unknown>, ms = 2_000) =>
    Promise.race([
      p.then(
        () => "resolved",
        (e: unknown) => e,
      ),
      new Promise(r => setTimeout(() => r("unsettled"), ms)),
    ]);

  beforeEach(() => {
    f.raw.exec(`CREATE TABLE test_writes (n INTEGER PRIMARY KEY)`);
  });

  it("a ROLLBACK TO that throws fails the turn: the write in flight and the kept ones are rejected by name", async () => {
    const db = {
      runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) =>
        f.db.runInTransaction(tx =>
          fn({
            ...tx,
            execute: async (sql, args) => {
              if (sql.startsWith("ROLLBACK TO")) throw new Error("no such savepoint");
              return tx.execute(sql, args);
            },
          }),
        ),
    };
    const batch = new DeliveryWriteBatch(db);
    const kept = batch.run(tx => tx.execute(`INSERT INTO test_writes (n) VALUES (1)`));
    const failing = batch.run(async () => {
      throw new Error("its own failure");
    });
    const [k, c] = await Promise.all([settledWithin(kept), settledWithin(failing)]);
    // MUTATION: the write in flight not rejected — "unsettled", its caller awaits for ever.
    expect(c).toBeInstanceOf(WriteTurnFailedError);
    expect(k).toBeInstanceOf(WriteTurnFailedError);
    // Nothing of the turn was kept.
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM test_writes`).get()).toEqual({ n: 0 });
  });

  it("a lane stall during a write rejects that write, and the writes it never took go on", async () => {
    let turns = 0;
    const db = {
      runInTransaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        turns += 1;
        if (turns > 1) return f.db.runInTransaction(fn);
        // The lane gives up on the turn while its write still runs.
        void f.db.runInTransaction(fn).catch(() => undefined);
        await new Promise(r => setTimeout(r, 20));
        throw new Error("db.lane_stalled");
      },
    };
    const batch = new DeliveryWriteBatch(db);
    let release: () => void = () => undefined;
    const stuck = batch.run(() => new Promise<void>(r => (release = r)));
    const later = batch.run(tx => tx.execute(`INSERT INTO test_writes (n) VALUES (2)`));
    const s = await settledWithin(stuck);
    expect(s).toBeInstanceOf(WriteTurnFailedError);
    expect((s as InstanceType<typeof WriteTurnFailedError>).cause).toEqual(
      new Error("db.lane_stalled"),
    );
    release();
    // MUTATION: the whole queue failed after a turn that took a write — `later` rejected.
    expect(await settledWithin(later)).toBe("resolved");
  });
});
