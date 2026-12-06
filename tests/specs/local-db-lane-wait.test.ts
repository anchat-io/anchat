/**
 * How long a write waits for its turn on the write connection, and
 * behind whom (`db.lane_waited`). Measurement only: the lane's order, bound and
 * semantics are held by `local-db-write-lane` and
 * `local-db-stall`.
 *
 * REAL LocalDb over node:sqlite; `performance.now()` is a clock the test moves.
 *
 * MUTATIONS (each makes the named case fail):
 *   - `released` counted after `next()` instead of before → `behind` misses the
 *     turn that just gave the lane up ("two queued turns")
 *   - `ahead` without the holder → 0 / 1 instead of 1 / 2 ("two queued turns")
 *   - the user-action rule dropped → "a labelled action with no wait"
 *   - `>=` LANE_WAIT_LOG_MS as `>` → "exactly at the threshold"
 *   - an origin defaulted to a label → "unlabelled stays null"
 */
import { DatabaseSync } from "node:sqlite";
import { LANE_WAIT_LOG_MS, LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { logger } from "@/infrastructure/logger";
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

let now = 0;
let db: LocalDb;
let infoLog: jest.SpyInstance;

/** Every `db.lane_waited` line logged so far, its fields. */
function waited(): Array<Record<string, unknown>> {
  return infoLog.mock.calls
    .filter(c => c[0] === "db.lane_waited")
    .map(c => c[1] as Record<string, unknown>);
}

beforeEach(async () => {
  now = 0;
  jest.spyOn(performance, "now").mockImplementation(() => now);
  infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  const raw = new DatabaseSync(":memory:");
  db = new LocalDb(new ChangeEmitter(), { openFn: async () => nodeSqliteAdapter(raw, []) });
  await db.initialize();
  raw.exec(`CREATE TABLE probe (id TEXT PRIMARY KEY)`);
  infoLog.mockClear();
});

afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

describe("two turns queued behind a sync apply", () => {
  it("measures wait and hold, counts ahead and behind, and passes the origin", async () => {
    const release = gate();
    const reached = gate();
    const sync = db.runInTransaction(
      async tx => {
        await tx.execute(`INSERT INTO probe (id) VALUES ('sync')`);
        reached.open();
        await release.passed;
      },
      { origin: "sync" },
    );
    await reached.passed;

    now = 10;
    const bare = db.execute(`INSERT INTO probe (id) VALUES ('bare')`);
    now = 20;
    const folder = db.runInTransaction(
      async tx => {
        await tx.execute(`INSERT INTO probe (id) VALUES ('folder')`);
        now = 130;
      },
      { origin: "folder-save" },
    );
    await settle();

    now = 100;
    release.open();
    await Promise.all([sync, bare, folder]);

    // The sync apply never waited and is the background: nothing said.
    // The bare write waited 90 ms (≥ 50): said, unlabelled, behind the sync.
    // The folder waited 80 ms behind both and held 30 ms: said.
    expect(waited()).toEqual([
      {
        origin: null,
        kind: "execute",
        wait_ms: 90,
        hold_ms: 0,
        ahead: 1,
        behind: { sync: 1 },
      },
      {
        origin: "folder-save",
        kind: "transaction",
        wait_ms: 80,
        hold_ms: 30,
        ahead: 2,
        behind: { sync: 1, unlabelled: 1 },
      },
    ]);
  });
});

describe("what is said", () => {
  it("a labelled action with no wait, always", async () => {
    await db.runInTransaction(async () => undefined, { origin: "send-text" });
    expect(waited()).toEqual([
      { origin: "send-text", kind: "transaction", wait_ms: 0, hold_ms: 0, ahead: 0, behind: {} },
    ]);
  });

  it("unlabelled stays null, and nothing under the threshold is said for it or the background", async () => {
    const release = gate();
    const reached = gate();
    const first = db.runInTransaction(async () => {
      reached.open();
      await release.passed;
    });
    await reached.passed;
    const unlabelled = db.runInTransaction(async () => undefined);
    const outbox = db.runInTransaction(async () => undefined, { origin: "outbox" });
    await settle();
    now = LANE_WAIT_LOG_MS - 1;
    release.open();
    await Promise.all([first, unlabelled, outbox]);
    expect(waited()).toEqual([]);
  });

  it("exactly at the threshold, the background is said", async () => {
    const release = gate();
    const reached = gate();
    const first = db.runInTransaction(async () => {
      reached.open();
      await release.passed;
    });
    await reached.passed;
    const outbox = db.runInTransaction(async () => undefined, { origin: "outbox" });
    await settle();
    now = LANE_WAIT_LOG_MS;
    release.open();
    await Promise.all([first, outbox]);
    expect(waited()).toEqual([
      {
        origin: "outbox",
        kind: "transaction",
        wait_ms: LANE_WAIT_LOG_MS,
        hold_ms: 0,
        ahead: 1,
        behind: { unlabelled: 1 },
      },
    ]);
  });
});
