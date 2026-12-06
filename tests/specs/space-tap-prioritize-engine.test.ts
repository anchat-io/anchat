/**
 * `SyncEngine.prioritizeTopic` on a topic already in flight folds into the
 * engine's own rerun (`syncRerun`); it never starts a second `sync.deltas` at
 * the same time. The REAL engine over SQLite; only the transport
 * is scripted.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRpc } from "../helpers/sync";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";

const FEED = "user/u1/feed";
let f: LocalDbFixture;
let engine: SyncEngine | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await engine?.stop();
  await f.close();
});

it("folds a priority pull on an in-flight topic into one rerun, with no concurrent sync.deltas", async () => {
  const requests: string[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>(r => (release = r));
  engine = new SyncEngine({
    rpc: makeRpc(async topic => {
      requests.push(topic);
      if (requests.length === 1) await held;
      return { events: [], latest_seq: 0, has_more: false };
    }),
    db: f.db,
    syncState: new SyncStateRepository(f.db as never),
    emitter: { emit: () => {}, emitImmediate: () => {}, on: () => () => {} },
    deviceId: async () => "pixel",
  } as never);

  await engine!.start();
  const first = engine!.syncTopic(FEED);
  await new Promise(r => setTimeout(r, 0));
  expect(requests).toEqual([FEED]);

  const priority = await engine!.prioritizeTopic(FEED);
  expect(priority.complete).toBe(false); // folded, not read to its end
  expect(requests).toEqual([FEED]); // no second request while one is in flight

  release();
  await first;
  expect(requests).toEqual([FEED, FEED]); // the folded request ran once, after
});
