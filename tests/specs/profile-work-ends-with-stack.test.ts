/**
 * Work a stack started ends with that stack (the Seeker, play dev build).
 *
 * After a cold push wake, as the app came to the front, the wake profile's stack was torn down
 * and the log said:
 *
 *   [ERROR] profile.door_read_failed  err=DoorSocketError: door.profile: the pool stopped [stopped]
 *   [ERROR] profile.distribution_failed {reason:"admitted"}
 *           err=NotWiredError: delivery plane: planeOf is not wired
 *
 * The profile distribution started on `admitted` was a job of the stack's lifetime, and the
 * quiesce waited for it — beside the delivery plane's stop, which unbinds `planeOf`. So the job
 * ran on into a decider its own teardown had already undone, and the end was said with the name
 * of a seam that was never built (an ERROR). Likewise the door read the teardown cut was said as
 * a failed read. Now:
 *
 *   - the decider answers nobody from the moment the stack's lifetime closes, and after the plane
 *     unbound it says the stack ended (`StackClosedError`, a stop): the job queues nothing more;
 *   - both ends are said as what they are — `infra.job_ended_by_shutdown` — and a real door
 *     failure stays an ERROR.
 *
 * Real ProfileDistribution over real SQLite (profileDistributionHarness) with the REAL `planeOf`
 * bound the way `wireDelivery` binds it, and the REAL `InfraLifetime` CompositionRoot runs the
 * jobs in. The real ProfileSync for the door read.
 *
 * MUTATIONS verified to fail this spec:
 *   - planeOf's `boundStackEnded` dropped (`NotWiredError` once unbound): case "unbound mid-pass"
 *     fails — `profile.distribution_failed` is logged as an error;
 *   - planeOf's `source.closing()` check dropped: case "closed, not yet unbound" fails — the grant
 *     is queued into the closing stack;
 *   - ProfileSync's shutdown rethrow dropped: "a door read the teardown cut" fails —
 *     `profile.door_read_failed` is an ERROR;
 *   - `isStopError` not naming `StackClosedError`: both distribution cases fail;
 *   - `isStopError` not naming a stopped door pool: "a door read the teardown cut" fails.
 */
import { relationsBy } from "../helpers/profileFixture";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { bindPlaneOf, relationOf } from "@/infrastructure/delivery/planeOf";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import type { DoorProfileReading } from "@/infrastructure/delivery/doorProfile";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let info: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info").mockImplementation(() => {});
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
  error = jest.spyOn(logger, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const errorsNamed = (name: string) => error.mock.calls.filter(c => c[0] === name);
const shutdownEnds = (label: string) =>
  info.mock.calls.filter(
    c => c[0] === "infra.job_ended_by_shutdown" && (c[1] as { label?: string })?.label === label,
  );

describe("the profile distribution ends with the stack it was started in", () => {
  let lifetime: InfraLifetime;
  let h: Harness;
  let unbind: () => void;
  let asked: ReturnType<typeof deferred<void>>;
  let held: ReturnType<typeof deferred<void>>;

  beforeEach(async () => {
    lifetime = new InfraLifetime();
    asked = deferred();
    held = deferred();
    h = await makeHarness({
      lifetime,
      relationOf,
      // The pass is held at its roster read, the point it was at when the stack was torn down.
      devicesGate: async () => {
        asked.resolve();
        await held.promise;
      },
    });
    // As `wireDelivery` binds it: the stack's closing is the lifetime's.
    unbind = bindPlaneOf({ selfUserId: SELF, db: h.db, closing: () => lifetime.closing });
    await h.giveRoot(3);
    // Bob, an accepted contact: the unasked pass grants him on the primary.
    conversation(h, "d-bob", "DIRECT", SELF);
    member(h, "d-bob", SELF);
    member(h, "d-bob", "bob");
    h.db.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('bob', 'd-bob', 1, 'active', 0)`,
      )
      .run();
    h.setDevices("bob", ["bob-1"]);
  });
  afterEach(async () => {
    unbind();
    await h.db.close();
  });

  it("a stack that stays up grants through the plane (the baseline the cases below cut)", async () => {
    held.resolve();
    h.dist.requestReconcile("admitted");
    await h.settle();
    expect(h.deposits().map(d => d.recipientUserId)).toEqual(["bob"]);
    expect(errorsNamed("profile.distribution_failed")).toEqual([]);
  });

  it("unbound mid-pass (the delivery plane stopped): nothing queued, said as a shutdown", async () => {
    h.dist.requestReconcile("admitted");
    await asked.promise;
    // The quiesce: the lifetime closes first, then the delivery plane's stop unbinds `planeOf`,
    // while the job is still waiting on its roster read.
    lifetime.close();
    unbind();
    held.resolve();
    await lifetime.idle();
    expect(h.deposits()).toEqual([]);
    expect(h.mail()).toEqual([]);
    // MUTATION (`NotWiredError` once unbound): `profile.distribution_failed` ERROR, as once seen.
    expect(errorsNamed("profile.distribution_failed")).toEqual([]);
    expect(shutdownEnds("profile.distribution")).toEqual([
      [
        "infra.job_ended_by_shutdown",
        { label: "profile.distribution", error: "planeOf: the stack it belongs to has closed" },
      ],
    ]);
  });

  it("closed, not yet unbound: the next question ends it, nothing queued into the closing stack", async () => {
    h.dist.requestReconcile("admitted");
    await asked.promise;
    lifetime.close();
    held.resolve();
    await lifetime.idle();
    // MUTATION (`closing` not asked): the grant is queued while the stack is torn down.
    expect(h.deposits()).toEqual([]);
    expect(errorsNamed("profile.distribution_failed")).toEqual([]);
    expect(shutdownEnds("profile.distribution")).toHaveLength(1);
  });
});

describe("a door read the stack's teardown cut is a shutdown, a real door failure an error", () => {
  let f: LocalDbFixture;
  let lifetime: InfraLifetime;
  let sync: ProfileSync;
  beforeEach(async () => {
    f = await makeLocalDb();
    lifetime = new InfraLifetime();
  });
  afterEach(async () => {
    sync.stop();
    await f.close();
  });

  function makeSync(read: () => Promise<DoorProfileReading>): ProfileSync {
    sync = new ProfileSync({
      selfUserId: () => SELF,
      acts: () => true,
      readRelationsOf: relationsBy(() => "delivery"),
      doorProfiles: { read },
      // This account's own profile (the start's sweep asks it): nothing published.
      rpc: {
        invoke: (async (op: string, payload: { user_ids: string[] }) => {
          if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
          return {
            profiles: payload.user_ids.map(id => ({ user_id: id, status: "not_published" })),
          };
        }) as never,
      },
      db: f.db,
      keys: new ProfileKeyRepository(f.db as never, fakeSealer),
      signerKey: async () => null,
      carriedFields: async () => [],
      queueKeyring: async () => undefined,
      run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
      isRunning: () => !lifetime.closing,
    });
    return sync;
  }

  it("the pool stopped under the read by the teardown: no door_read_failed error", async () => {
    const reading = deferred<DoorProfileReading>();
    const reached = deferred();
    const s = makeSync(() => {
      reached.resolve();
      return reading.promise;
    });
    s.start();
    s.request(["carol"], "profile-screen");
    await reached.promise;
    lifetime.close();
    reading.reject(new DoorSocketError("stopped", "door.profile: the pool stopped"));
    await lifetime.idle();
    // MUTATION (no shutdown rethrow): `profile.door_read_failed` ERROR for the stack's own end.
    expect(errorsNamed("profile.door_read_failed")).toEqual([]);
    expect(errorsNamed("profile.sync_failed")).toEqual([]);
    expect(shutdownEnds("profile.sync")).toHaveLength(1);
  });

  it("a door read that fails while the stack is up stays an error", async () => {
    const s = makeSync(async () => {
      throw new Error("door answered garbage");
    });
    s.start();
    s.request(["carol"], "profile-screen");
    await lifetime.idle();
    expect(errorsNamed("profile.door_read_failed")).toHaveLength(1);
    expect(shutdownEnds("profile.sync")).toEqual([]);
  });
});
