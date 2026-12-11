/**
 * A turn of the JS thread that held it 100 ms or more is logged, named by the database work
 * that ran across it.
 *
 * Lane turns were measured holding the write connection for 300-800 ms on one-row reads, and
 * the app's loop probe showed the thread itself running 100-700 ms late: the database's share
 * and everything else's could not be told apart. `js.long_task` says for how long and during
 * which lane turns and reads.
 *
 * REAL LocalDb over real SQLite and the REAL probe on real timers; the thread is held by a
 * synchronous busy loop inside the work, as a long render or a synchronous decrypt holds it.
 *
 * MUTATIONS (each makes the named case fail):
 *   - the lane's grant does not name its turn             → "names the lane turn that held it"
 *   - an unlabelled transaction not named by its statement → "names an unlabelled transaction"
 *   - reads not named                                      → "names a read"
 *   - the probe runs whatever the app's state             → "says nothing while the app is not in front"
 *   - the threshold dropped                               → "says nothing of a short turn"
 */
import { AppState } from "react-native";
import { jsLongTask, LONG_TASK_MS } from "@/infrastructure/db/jsLongTask";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

/** Hold the JS thread, as synchronous work does. */
function holdThread(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy
  }
}

/** Let the probe's next tick run. */
const nextTick = () => new Promise<void>(r => setTimeout(r, 80));

let f: LocalDbFixture;
let info: jest.SpyInstance;
const longTasks = () =>
  info.mock.calls
    .filter(c => c[0] === "js.long_task")
    .map(c => c[1] as { ms: number; during: string[] });

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw.exec(`CREATE TABLE probe (id INTEGER PRIMARY KEY)`);
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  (AppState as { currentState: string }).currentState = "active";
});

afterEach(async () => {
  jsLongTask.detach();
  info.mockRestore();
  (AppState as { currentState: string }).currentState = "active";
  await f.close();
});

describe("js.long_task", () => {
  it("names the lane turn that held it, by its origin", async () => {
    jsLongTask.attach();
    await f.db.runInTransaction(
      async tx => {
        await tx.execute(`INSERT INTO probe (id) VALUES (1)`);
        holdThread(LONG_TASK_MS + 60);
      },
      { origin: "folder-save" },
    );
    await nextTick();
    const [report] = longTasks();
    expect(report.ms).toBeGreaterThanOrEqual(LONG_TASK_MS);
    // MUTATION (grant names nothing): `during` is empty.
    expect(report.during).toContain("folder-save");
  });

  it("names an unlabelled transaction by its first statement", async () => {
    jsLongTask.attach();
    await f.db.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO probe (id) VALUES (2)`);
      holdThread(LONG_TASK_MS + 60);
    });
    await nextTick();
    const [report] = longTasks();
    // MUTATION (not named by its statement): only "transaction".
    expect(report.during).toContain("INSERT INTO probe (id) VALUES (2)");
  });

  it("names a read", async () => {
    jsLongTask.attach();
    await f.db.getAll(`SELECT id FROM probe WHERE id > ?`, [0]);
    holdThread(LONG_TASK_MS + 60);
    await nextTick();
    const [report] = longTasks();
    // MUTATION (reads not named): no `read` entry (the lane's own name for its fallback turn
    // here, with no read connection, is the bare head).
    expect(report.during).toContain("read SELECT id FROM probe WHERE id > ?");
  });

  it("says nothing while the app is not in front: a suspended app's timer is late too", async () => {
    (AppState as { currentState: string }).currentState = "background";
    jsLongTask.attach();
    holdThread(LONG_TASK_MS + 60);
    await nextTick();
    expect(longTasks()).toEqual([]);
  });

  it("says nothing of a short turn", async () => {
    jsLongTask.attach();
    await nextTick();
    holdThread(20);
    await nextTick();
    expect(longTasks()).toEqual([]);
  });
});
