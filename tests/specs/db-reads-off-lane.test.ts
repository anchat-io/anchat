/**
 * Reads that need no write of their own caller do not queue on the write lane.
 *
 * The tap's first step was a fresh read of the attachments' sum, a turn on the
 * one write connection: with 61-78 turns ahead (a return's sync, the outbox) the
 * photo was not compressed, sealed or drawn for up to 18 s. The sum is read on
 * the read connection now; a total a moment behind the last commit decides the
 * same, and the server's gate is the real one.
 *
 * REAL LocalDb and the REAL quota check over real SQLite: one database file in
 * WAL mode, the LocalDb on one connection (its write lane), a second connection
 * as the read connection, as on a phone.
 *
 * The account records' "listed once" question is asked the same way by the stack's first
 * listing and by a push wake: on the read connection, not as a transaction of one read. A
 * listing a moment old that is not seen yet costs one more listing; "listed" is never seen
 * before its commit.
 *
 * MUTATIONS (each makes the named case fail):
 *   - the quota read back to `getAllFresh`                 → "answers while 50 write turns are queued"
 *   - `ensureListed` reads through a transaction again      → "the first listing's question"
 *   - `listedOnce()` without a transaction reads fresh      → "the first listing's question"
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import {
  assertWithinStorageQuota,
  StorageQuotaExceededError,
} from "@/core/use-cases/attachments/storageQuota";
import { getStorageQuotaBytes } from "@/features/subscription/gates";
import { AccountRecordRepository } from "@/data/repositories/AccountRecordRepository";
import { AccountRecordSync } from "@/infrastructure/records/AccountRecordSync";
import { nodeSqliteAdapter } from "../helpers/localDb";

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

function gate() {
  let open!: () => void;
  const passed = new Promise<void>(r => {
    open = r;
  });
  return { passed, open };
}

let dir: string;
let db: LocalDb;
let reader: DatabaseSync;
/** The two connections as the app holds them: reads on one, the write lane on the other. */
let handle: Pick<LocalDb, "get" | "getAll" | "getFresh" | "getAllFresh">;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reads-off-lane-"));
  const file = path.join(dir, "db.sqlite");
  const writer = new DatabaseSync(file);
  writer.exec("PRAGMA journal_mode = WAL");
  db = new LocalDb(new ChangeEmitter(), { openFn: async () => nodeSqliteAdapter(writer, []) });
  await db.initialize();
  writer.exec(`CREATE TABLE lane_probe (id INTEGER PRIMARY KEY)`);
  reader = new DatabaseSync(file);
  const read = nodeSqliteAdapter(reader, []);
  handle = {
    get: (async (sql: string, args: readonly unknown[] = []) =>
      read.getFirstAsync(sql, args)) as LocalDb["get"],
    getAll: (async (sql: string, args: readonly unknown[] = []) =>
      read.getAllAsync(sql, args)) as LocalDb["getAll"],
    getFresh: db.getFresh.bind(db),
    getAllFresh: db.getAllFresh.bind(db),
  };
});

afterEach(async () => {
  reader.close();
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A transaction held open on the write lane, and 50 writes queued behind it. */
async function busyLane() {
  const reached = gate();
  const release = gate();
  const held = db.runInTransaction(async tx => {
    await tx.execute(`INSERT INTO lane_probe (id) VALUES (0)`);
    reached.open();
    await release.passed;
  });
  await reached.passed;
  const queued = Array.from({ length: 50 }, (_, i) =>
    db.execute(`INSERT INTO lane_probe (id) VALUES (?)`, [i + 1]),
  );
  return {
    drain: async () => {
      release.open();
      await held;
      await Promise.all(queued);
    },
  };
}

describe("the quota read at a tap", () => {
  it("answers while 50 write turns are queued behind a held transaction", async () => {
    const lane = await busyLane();
    let answered = false;
    const check = assertWithinStorageQuota("u-1", 1, {
      db: handle,
      tierOf: async () => "FREE",
    }).then(() => {
      answered = true;
    });
    await settle();
    // MUTATION (`getAllFresh`): still waiting for its turn behind the 51 ahead of it.
    expect(answered).toBe(true);
    await check;
    await lane.drain();
  });

  it("still refuses past the quota, from the read connection", async () => {
    const limit = getStorageQuotaBytes("FREE");
    if (limit === null) throw new Error("the FREE tier has a quota");
    await expect(
      assertWithinStorageQuota("u-1", limit + 1, { db: handle, tierOf: async () => "FREE" }),
    ).rejects.toBeInstanceOf(StorageQuotaExceededError);
  });
});

describe("whether the account's records were ever listed here", () => {
  it("the first listing's question answers while the lane is busy, and finds the listing", async () => {
    await db.execute(`INSERT INTO account_records_listed (id, listed_ms) VALUES (1, 1)`);
    const repo = new AccountRecordRepository(handle);
    const sync = new AccountRecordSync({
      db,
      repo,
      // Reached only if the listing were not found: a listing asks the server.
      rpc: {
        invoke: async () => {
          throw new Error("listed already: nothing to ask the server");
        },
      },
    } as never);
    const lane = await busyLane();
    let answered = false;
    const ensured = sync.ensureListed().then(() => {
      answered = true;
    });
    await settle();
    // MUTATION (a transaction of one read, or a fresh read): waiting behind the 51 turns.
    expect(answered).toBe(true);
    await ensured;
    await lane.drain();
  });
});
