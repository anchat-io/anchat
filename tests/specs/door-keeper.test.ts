/**
 * The DoorKeeper:
 * pool refill, epoch renewal both ways, the re-hand-over after an own device's
 * revocation, presence flags following Ghost Trail and the exemptions, the
 * intro door's rotation, the call grant — and the presence poll through a door.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { handedRingKey } from "@/data/crypto/v2/ringKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { MAX_RECORD_BLOB_BASE64, sealRecord } from "@/data/crypto/v2/accountRecord";
import {
  DOOR_READY_SOON_MS,
  DOORS_NOT_READY,
  DoorPoolEmptyError,
  doorOutlivesTtl,
  DOORS_CHANGED,
  HANDED_DOOR_FUTURE_SKEW_MIN,
  mergeDoorsFromPeer,
  POOL_LOW_WATER,
  POOL_MINT_COUNT,
  POOL_PENDING_CAP,
  QR_MAX_HELD,
  readContact,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import { RpcError } from "@/infrastructure/sync/types";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { DOOR_READY_WAIT_MS } from "@/config/deliveryTiming";
import { PresenceByDoor, readPresenceAnswer } from "@/infrastructure/delivery/presenceByDoor";
import {
  makeIntroDoorReader,
  makeUsernameTagReader,
} from "@/infrastructure/delivery/introDoorReader";
import { DoorProfiles } from "@/infrastructure/delivery/doorProfile";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";
import { logger } from "@/infrastructure/logger";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const DAY = 24 * 3600 * 1000;
const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

async function befriend(A: Party, B: Party): Promise<void> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
}

describe("the pool", () => {
  it("mints a batch when empty, nothing while full, and again below the low-water mark", async () => {
    const A = makeParty("alice");
    expect(await A.doors.ensurePool()).toBe("minted");
    expect(await A.doors.ensurePool()).toBe("full");
    await A.db.runInTransaction(async tx => {
      await A.doors.takeFromPool(tx as never, POOL_MINT_COUNT - POOL_LOW_WATER + 1);
    });
    // MUTATION: a taken door left in the pool → "full", and the pool runs dry.
    expect(await A.doors.ensurePool()).toBe("minted");
  });

  it("two fills asked at once mint one batch, and a joiner that needs more runs once more", async () => {
    const A = makeParty("alice");
    // MUTATION: the flight not joined — both read the empty pool and each mints a batch.
    expect(await Promise.all([A.doors.ensurePool(), A.doors.ensurePool()])).toEqual([
      "minted",
      "minted",
    ]);
    expect(A.mints).toHaveLength(1);

    // Ten usable doors: enough for a plain fill, short of sixteen introductions.
    await A.db.runInTransaction(async tx => {
      await A.doors.takeFromPool(tx as never, POOL_MINT_COUNT - 10);
    });
    // MUTATION: a joiner takes the flight's answer whatever it asked for — "full", no mint.
    expect(
      await Promise.all([A.doors.ensurePool(), A.doors.ensurePool({ pending: POOL_PENDING_CAP })]),
    ).toEqual(["full", "minted"]);
    expect(A.mints).toHaveLength(2);
  });

  it("a taken door leaves the pool record in the taking transaction", async () => {
    const A = makeParty("alice");
    await A.doors.ensurePool();
    const [door] = await A.db.runInTransaction(tx => A.doors.takeFromPool(tx as never, 1));
    const pool = A.records.puts.filter(p => p.kind === "door-pool").at(-1)!.body as {
      doors: Array<{ door_id: string }>;
    };
    // MUTATION: the pool keeps handed doors → it grows with every hand-over
    // until it seals past the record limit.
    expect(pool.doors.map(d => d.door_id)).not.toContain(door.door_id);
    expect(pool.doors).toHaveLength(POOL_MINT_COUNT - 1);
  });

  it("the largest pool a device can hold seals under the record limit", () => {
    // About the length of an Orama door capability token (32
    // doors sealed to 18,496 base64 characters).
    const token = "t".repeat(360);
    const door = (i: number) => ({
      door_id: i.toString(16).padStart(32, "0"),
      token,
      kind: "contact",
      expires_min: 29_376_000 + i,
    });
    const qr = (i: number) => ({
      door_id: (1000 + i).toString(16).padStart(32, "0"),
      token,
      kind: "qr" as const,
      expires_min: 29_376_000,
      secret: "c".repeat(32),
      valid_until_min: 29_376_000,
    });
    const largest = POOL_LOW_WATER - 1 + POOL_MINT_COUNT;
    const sealed = sealRecord({
      root: new Uint8Array(32).fill(7),
      userId: "alice",
      kind: "door-pool",
      key: "dev-a",
      setAt: 1024,
      body: {
        doors: Array.from({ length: largest }, (_, i) => door(i)),
        qr: Array.from({ length: QR_MAX_HELD }, (_, i) => qr(i)),
      },
    });
    // MUTATION: MAX_RECORD_BLOB_BASE64 back at 16384 → past the limit.
    expect(toBase64(sealed.blob).length).toBeLessThanOrEqual(MAX_RECORD_BLOB_BASE64);
  });

  it("refills when the oldest unhanded door has less than four days left", async () => {
    const A = makeParty("alice");
    await A.doors.ensurePool();
    A.clock.now += 3.5 * DAY; // 7-day doors with 3.5 days left
    expect(await A.doors.ensurePool()).toBe("minted");
    // The short-lived doors leave with the refill: the pool never holds two
    // batches, which would seal past the record limit.
    // MUTATION: keep every unexpired door → 64 doors.
    const pool = A.records.puts.filter(p => p.kind === "door-pool").at(-1)!.body as {
      doors: unknown[];
    };
    expect(pool.doors).toHaveLength(POOL_MINT_COUNT);
  });

  it("asks the router only for a batch it mints (32, design S4)", async () => {
    const A = makeParty("alice");
    // The double refuses any other count, as the router does (`door_batch`).
    // MUTATION: POOL_MINT_COUNT = 16 → VALIDATION_FAILED door_batch.
    expect(await A.doors.ensurePool()).toBe("minted");
    expect(POOL_MINT_COUNT).toBe(32);
  });
});

describe("the gate in front of a person's act", () => {
  /**
   * A party whose every mint waits until `release()`, on a stack `lifetime` can close; `due` is
   * what the fill's schedule answers (null: no fill coming).
   */
  function heldFill(due: { ms: number | null } = { ms: null }, socket = { up: true }) {
    let release: () => void = () => undefined;
    const held = new Promise<void>(r => {
      release = r;
    });
    const lifetime = new InfraLifetime();
    const A = makeParty("alice", {
      mintHeld: () => held,
      gate: {
        fillDueInMs: () => due.ms,
        connected: () => socket.up,
        wait: (arm, ms) => lifetime.wait(arm, ms),
        closing: () => lifetime.closing,
      },
    });
    // Whether the gate read the pool (one fresh read of the record each time).
    const reads = jest.spyOn(A.doors as unknown as { poolHolds(): Promise<boolean> }, "poolHolds");
    return { A, lifetime, release, due, reads, socket };
  }
  const notReady = expect.objectContaining({ code: DOORS_NOT_READY });
  const tick = () => new Promise(r => setImmediate(r));

  afterEach(() => jest.useRealTimers());

  it("waits for a fill in flight and returns once it landed, asking the server nothing", async () => {
    const { A, release } = heldFill();
    const filling = A.doors.ensurePool();
    let ready = false;
    const gate = A.doors.doorReady().then(() => {
      ready = true;
    });
    await tick();
    expect(ready).toBe(false);
    release();
    await filling;
    await gate;
    expect(ready).toBe(true);
    // The fill's own mint, and nothing of the gate's.
    expect(A.rpcCalls.n).toBe(1);
  });

  it("a fill that never settles is not ready at the bound", async () => {
    jest.useFakeTimers();
    const { A } = heldFill();
    void A.doors.ensurePool();
    const gate = A.doors.doorReady();
    const settled = jest.fn();
    gate.then(settled, settled);
    await jest.advanceTimersByTimeAsync(DOOR_READY_WAIT_MS - 1_000);
    A.clock.now += DOOR_READY_WAIT_MS - 1_000;
    expect(settled).not.toHaveBeenCalled();
    // MUTATION: no bound — the wait starts again and never settles.
    A.clock.now += 1_000;
    await jest.advanceTimersByTimeAsync(1_000);
    expect(settled).toHaveBeenCalled();
    await expect(gate).rejects.toEqual(notReady);
    expect(A.rpcCalls.n).toBe(1);
  });

  it("the stack's end ends the wait", async () => {
    const { A, lifetime } = heldFill({ ms: 0 });
    const gate = A.doors.doorReady();
    const settled = jest.fn();
    gate.then(settled, settled);
    await tick();
    expect(settled).not.toHaveBeenCalled();
    lifetime.close();
    await tick();
    // MUTATION: the stack's wait not used — the gate outlives the stack by its fifteen seconds.
    expect(settled).toHaveBeenCalled();
    await expect(gate).rejects.toEqual(notReady);
  });

  it("with no fill coming it returns at once, reading nothing and asking nothing", async () => {
    const { A, reads } = heldFill();
    // MUTATION: the pool read first — every act pays a database turn.
    await expect(A.doors.doorReady()).resolves.toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    // MUTATION: the gate fills the pool itself — a mint caused by the person's tap.
    expect(A.rpcCalls.n).toBe(0);
  });

  it("a fill due further off than its first retry step is not waited for: not ready at once", async () => {
    const { A } = heldFill({ ms: DOOR_READY_SOON_MS + 1 });
    // MUTATION: every owed fill waited for — offline, a 15 s spinner.
    await expect(A.doors.doorReady()).rejects.toEqual(notReady);
    expect(A.rpcCalls.n).toBe(0);
  });

  it("a fill due within its first retry step is waited for, and ends not ready when it stops coming", async () => {
    const { A, due } = heldFill({ ms: DOOR_READY_SOON_MS });
    const settled = jest.fn();
    const gate = A.doors.doorReady();
    gate.then(settled, settled);
    await tick();
    expect(settled).not.toHaveBeenCalled();
    due.ms = null;
    A.doors.poolChanged();
    await expect(gate).rejects.toEqual(notReady);
    expect(A.rpcCalls.n).toBe(0);
  });

  it("offline, a fill the serving run owes is not waited for: not ready at once", async () => {
    // The serving run began (its fill owed, about to run) but its listing and register hang on a
    // socket that is down.
    const { A, reads } = heldFill({ ms: 0 }, { up: false });
    const settled = jest.fn();
    A.doors.doorReady().then(settled, settled);
    await tick();
    // MUTATION: the socket not asked — the person waits out the whole fifteen seconds.
    expect(settled).toHaveBeenCalled();
    await expect(A.doors.doorReady()).resolves.toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    expect(A.rpcCalls.n).toBe(0);
  });

  it("the socket drops while the gate waits: not ready at once", async () => {
    const { A, socket } = heldFill({ ms: 0 });
    const settled = jest.fn();
    const gate = A.doors.doorReady();
    gate.then(settled, settled);
    await tick();
    expect(settled).not.toHaveBeenCalled();
    socket.up = false;
    // What the composition root does on every change of the socket's state.
    A.doors.poolChanged();
    await tick();
    expect(settled).toHaveBeenCalled();
    await expect(gate).rejects.toEqual(notReady);
  });

  it("a page's stop counts any fill on its way, however far off its next try", async () => {
    const { A, due, socket, release } = heldFill();
    expect(A.doors.doorsComing()).toBe(false);
    // A slow mint's retry, a minute away: not waited for by a person, but coming for a page.
    due.ms = 60_000;
    // MUTATION: only a fill at most its first retry step away — the landing does not pull again.
    expect(A.doors.doorsComing()).toBe(true);
    due.ms = null;
    const filling = A.doors.ensurePool();
    expect(A.doors.doorsComing()).toBe(true);
    socket.up = false;
    expect(A.doors.doorsComing()).toBe(false);
    release();
    await filling;
  });

  it("a scan's own deadline is shared: past it, not ready", async () => {
    jest.useFakeTimers();
    const { A } = heldFill({ ms: 0 });
    const gate = A.doors.doorReady(A.clock.now + 2_000);
    const settled = jest.fn();
    gate.then(settled, settled);
    A.clock.now += 2_000;
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(gate).rejects.toEqual(notReady);
  });
});

describe("an act run first, waiting only for the first doors", () => {
  function party(due: { ms: number | null } = { ms: null }, socket = { up: true }) {
    let release: () => void = () => undefined;
    const held = new Promise<void>(r => {
      release = r;
    });
    const lifetime = new InfraLifetime();
    const A = makeParty("alice", {
      mintHeld: () => held,
      gate: {
        fillDueInMs: () => due.ms,
        connected: () => socket.up,
        wait: (arm, ms) => lifetime.wait(arm, ms),
        closing: () => lifetime.closing,
      },
    });
    const gate = jest.spyOn(A.doors, "doorReady");
    return { A, release, due, gate };
  }
  const takeOne = (A: ReturnType<typeof makeParty>) => () =>
    A.db.runInTransaction(async tx => {
      await A.doors.takeFromPool(tx as never, 1);
      return "took";
    });

  it("a pool that holds a door runs the act once, with no gate and no call", async () => {
    const { A, release, gate } = party();
    release();
    await A.doors.ensurePool();
    const calls = A.rpcCalls.n;
    const act = jest.fn(takeOne(A));
    await expect(A.doors.withFirstDoors(act)).resolves.toBe("took");
    expect(act).toHaveBeenCalledTimes(1);
    // MUTATION: the gate in front of the act — every act reads the pool first.
    expect(gate).not.toHaveBeenCalled();
    expect(A.rpcCalls.n).toBe(calls);
  });

  it("an empty pool while a fill is in flight: waited out once, the act run again", async () => {
    const { A, release } = party();
    const filling = A.doors.ensurePool();
    // The fill is out (its mint unanswered) when the act runs.
    await new Promise(r => setImmediate(r));
    const act = jest.fn(takeOne(A));
    const done = A.doors.withFirstDoors(act);
    await new Promise(r => setImmediate(r));
    release();
    await filling;
    await expect(done).resolves.toBe("took");
    expect(act).toHaveBeenCalledTimes(2);
    // The fill's own mint only.
    expect(A.rpcCalls.n).toBe(1);
  });

  it("an empty pool with no fill coming throws the take's own error: never 'still getting ready'", async () => {
    const { A, gate } = party();
    const act = jest.fn(takeOne(A));
    // MUTATION: `DOORS_NOT_READY` there — hours after launch the person reads it for a pool the
    //   door pass refills.
    await expect(A.doors.withFirstDoors(act)).rejects.toBeInstanceOf(DoorPoolEmptyError);
    expect(act).toHaveBeenCalledTimes(1);
    expect(gate).not.toHaveBeenCalled();
    expect(A.rpcCalls.n).toBe(0);
  });

  it("offline with the serving run's fill owed: the take's own error at once", async () => {
    const { A, gate } = party({ ms: 0 }, { up: false });
    const act = jest.fn(takeOne(A));
    const settled = jest.fn();
    const done = A.doors.withFirstDoors(act);
    done.then(settled, settled);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    // MUTATION: the socket not asked — the act waits its fifteen seconds for a fill that hangs.
    expect(settled).toHaveBeenCalled();
    await expect(done).rejects.toBeInstanceOf(DoorPoolEmptyError);
    expect(act).toHaveBeenCalledTimes(1);
    expect(gate).not.toHaveBeenCalled();
  });

  it("a second empty pool is not ready, and the act is never run a third time", async () => {
    const { A, due } = party({ ms: 0 });
    const act = jest.fn(async () => {
      // The fill lands empty-handed for this act: the pool changed, still nothing to take.
      if (act.mock.calls.length === 1) {
        setImmediate(() => {
          due.ms = 0;
          A.doors.poolChanged();
        });
      }
      throw new DoorPoolEmptyError();
    });
    // The wait sees a door once (a fresh read) so the act runs again, and finds none again.
    jest
      .spyOn(A.doors as unknown as { poolHolds(): Promise<boolean> }, "poolHolds")
      .mockResolvedValue(true);
    await expect(A.doors.withFirstDoors(act)).rejects.toEqual(
      expect.objectContaining({ code: DOORS_NOT_READY }),
    );
    // MUTATION: a third run — the act loops while the pool stays short.
    expect(act).toHaveBeenCalledTimes(2);
    expect(A.rpcCalls.n).toBe(0);
  });

  it("any other failure of the act is thrown as it came, with no wait", async () => {
    const { A, gate } = party({ ms: 0 });
    const boom = new Error("refused for its own reason");
    await expect(A.doors.withFirstDoors(() => Promise.reject(boom))).rejects.toBe(boom);
    expect(gate).not.toHaveBeenCalled();
  });
});

describe("hand-overs and their epoch", () => {
  it("renews every active contact once its newest door from us is older than the epoch — both ways", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    expect((await A.doors.handoverPass()).renewed).toBe(0);
    A.clock.now += 3 * DAY + 1;
    B.clock.now += 3 * DAY + 1;
    // MUTATION: the epoch test inverted → no renewal, and doors run out in a week.
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    expect((await B.doors.handoverPass()).renewed).toBe(1);
    await deliver(A, B);
    await deliver(B, A);
    const onB = await readContact(B.db as never, A.userId);
    expect(onB!.doors_from_peer.length).toBe(2); // the newest two are kept
  });

  it("lists the relations from the contact records, never from the `contacts` projection", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    // The projection is the screens' and relationOf's: emptied here, the renewal
    // must still find the relation in the records it is written from.
    A.db.raw.prepare(`DELETE FROM contacts`).run();
    A.clock.now += 3 * DAY + 1;
    // MUTATION: handoverPass selecting from `contacts` again → 0 renewed here.
    expect((await A.doors.handoverPass()).renewed).toBe(1);
  });

  it("a removed own device's doors are pruned per contact, and the pass re-hands each contact once", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    const C = makeParty("carol");
    await goLive(A);
    await goLive(B);
    await goLive(C);
    await befriend(A, B);
    await befriend(C, B);
    // B's accepts handed doors issued by dev-bob; pretend another device of B issued them.
    const reissue = (peer: Party) =>
      B.db.runInTransaction(async tx => {
        const c = (await readContact(tx as never, peer.userId))!;
        await B.records.put(
          "contact",
          peer.userId,
          {
            ...c,
            doors_to_peer: c.doors_to_peer.map(d => ({ ...d, issued_by_device: "dev-bob-2" })),
          },
          tx,
        );
      });
    await reissue(A);
    await reissue(C);
    // Carol also holds a live door B's own device handed lately: she is only pruned.
    B.clock.now += 2 * 3600_000;
    await B.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, C.userId))!;
      await B.doors.queueHandover(tx as never, C.userId, c);
    });
    const handovers = () =>
      B.queued.filter(
        q =>
          (q.payload as { type?: string }).type === "door.handover" &&
          ((q.payload as { body: { doors: unknown[] } }).body.doors.length ?? 0) > 0,
      );
    const before = handovers().length;
    // The second contact's write fails: the first's prune still lands (one transaction per
    // contact), and the error is thrown as it came.
    const put = B.records.put.bind(B.records);
    let contactPuts = 0;
    const spy = jest.spyOn(B.records, "put").mockImplementation(async (kind, key, body, tx) => {
      if (kind === "contact" && ++contactPuts === 2) throw new Error("one contact's write fails");
      return put(kind, key, body, tx);
    });
    await expect(B.doors.pruneRemovedOwnDoors(new Set(["dev-bob-2"]))).rejects.toThrow(
      "one contact's write fails",
    );
    spy.mockRestore();
    // MUTATION (one transaction for every contact): the first prune rolls back with the second.
    const prunedSoFar = await Promise.all(
      [A, C].map(async p => (await readContact(B.db as never, p.userId))!.revoked_to?.length ?? 0),
    );
    expect(prunedSoFar.sort()).toEqual([0, 1]);
    expect((await B.doors.pruneRemovedOwnDoors(new Set(["dev-bob-2"]))).pruned).toBe(1);
    const a = (await readContact(B.db as never, A.userId))!;
    // MUTATION: keeping the removed device's doors listed → contacts wait on dead doors.
    expect(a.doors_to_peer).toEqual([]);
    // Named in `revoked_to`: a sibling's copy brings nothing back, and the step,
    // asked again for every removed device on every pass, finds nothing.
    // MUTATION (filtered only): the merge returns the dead doors, and they are pruned every pass.
    expect(a.revoked_to?.length).toBe(1);
    expect((await B.doors.pruneRemovedOwnDoors(new Set(["dev-bob-2"]))).pruned).toBe(0);
    // The prune hands nothing; the pass hands Alice ONE door, Carol none (she holds a live one).
    // MUTATION (a hand-over queued by the prune too): two doors for Alice, one past the floor.
    expect(handovers().length).toBe(before);
    expect((await B.doors.handoverPass()).renewed).toBe(1);
    expect(handovers().length).toBe(before + 1);
    expect(handovers().at(-1)!.payload).toMatchObject({ peer_user_id: A.userId });
    expect((await B.doors.handoverPass()).renewed).toBe(0);
  });

  it("an empty pool fails no prune: the pass re-hands at its next run", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    await B.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, A.userId))!;
      await B.records.put(
        "contact",
        A.userId,
        {
          ...c,
          doors_to_peer: c.doors_to_peer.map(d => ({ ...d, issued_by_device: "dev-bob-2" })),
        },
        tx,
      );
    });
    const take = jest.spyOn(B.doors, "takeFromPool").mockRejectedValue(new DoorPoolEmptyError());
    expect((await B.doors.pruneRemovedOwnDoors(new Set(["dev-bob-2"]))).pruned).toBe(1);
    expect(take).not.toHaveBeenCalled();
    expect(await B.doors.handoverPass()).toEqual({ renewed: 0, stated: 0 });
    take.mockRestore();
    expect((await B.doors.handoverPass()).renewed).toBe(1);
  });

  it("a peer's door recorded closed raises DOORS_CHANGED for that peer, once", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const doorId = (await readContact(A.db as never, B.userId))!.doors_from_peer[0].door_id;
    const emitted: unknown[] = [];
    const close = () =>
      A.db.runInTransaction(async tx => {
        const spy = jest.spyOn(tx, "emit").mockImplementation((topic, payload) => {
          emitted.push([topic, payload]);
        });
        await A.doors.markClosed(B.userId, doorId, tx as never);
        spy.mockRestore();
      });
    await close();
    // MUTATION (not raised): the pass keeps naming the dead door until the next hour.
    expect(emitted).toEqual([[DOORS_CHANGED, { userId: B.userId }]]);
    // Already closed: nothing written, nothing raised.
    await close();
    expect(emitted).toHaveLength(1);
  });

  it("a hand-over says which of the recipient's roster versions the sender holds, and the recipient keeps it", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    // Bob holds Alice's roster at v3 when he accepts; Alice holds none of Bob's.
    B.heldRosterVersions.set(A.userId, 3);
    await befriend(A, B);
    const handover = B.ops("dm.control").find(
      r =>
        (r.payload as { type?: string; body?: { doors?: unknown[] } }).type === "door.handover" &&
        ((r.payload as { body: { doors: unknown[] } }).body.doors.length ?? 0) > 0,
    );
    // MUTATION: not told — a full recovery's proof to Bob starts at Alice's genesis.
    expect((handover!.payload as { body: { holds_roster?: number } }).body.holds_roster).toBe(3);
    expect((await readContact(A.db as never, B.userId))!.peer_holds_roster).toBe(3);
    // Alice holds none of Bob's: her hand-over says nothing, and Bob's record keeps nothing.
    expect((await readContact(B.db as never, A.userId))!.peer_holds_roster).toBeUndefined();

    // Bob's roster of Alice moves to v5, and his epoch's hand-over says so.
    B.heldRosterVersions.set(A.userId, 5);
    // Both clocks move: a door minted 4 days on is past the TTL to a clock left behind.
    A.clock.now += 4 * DAY;
    B.clock.now += 4 * DAY;
    await B.doors.handoverPass();
    await deliver(B, A);
    expect((await readContact(A.db as never, B.userId))!.peer_holds_roster).toBe(5);
  });

  it("A hand-over WITH doors and no holds_roster drops the floor to 0; an intro-only one keeps it", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    B.heldRosterVersions.set(A.userId, 3);
    await befriend(A, B);
    expect((await readContact(A.db as never, B.userId))!.peer_holds_roster).toBe(3);
    const nowMin = Math.floor(A.clock.now / 60_000);
    const handed = { door_id: "c".repeat(32), token: "fresh.mac", expires_min: nowMin + 60 };
    const merge = (body: Parameters<typeof A.doors.mergeHandover>[2]) =>
      A.db.runInTransaction(tx =>
        A.doors.mergeHandover(tx as never, { userId: B.userId, deviceId: B.deviceId }, body),
      );
    // An intro-only hand-over says nothing of the roster.
    expect(await merge({ doors: [], intro: introOf(B) })).toBe("merged");
    expect((await readContact(A.db as never, B.userId))!.peer_holds_roster).toBe(3);
    // Bob's full recovery: his new phone holds none of Alice's roster.
    expect(await merge({ doors: [handed] })).toBe("merged");
    // MUTATION: kept — the floor stays at Alice's head and no proof is carried to Bob again.
    expect((await readContact(A.db as never, B.userId))!.peer_holds_roster).toBe(0);
  });

  it("A door stated past the TTL is dropped by name; the rest of the hand-over stands", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const before = (await readContact(A.db as never, B.userId))!;
    const nowMin = Math.floor(A.clock.now / 60_000);
    const far = (i: number) => ({
      door_id: `${i}`.repeat(32),
      token: `far${i}.mac`,
      expires_min: nowMin + 7 * 24 * 60 + HANDED_DOOR_FUTURE_SKEW_MIN + 1,
    });
    const genuine = { door_id: "d".repeat(32), token: "genuine.mac", expires_min: nowMin + 60 };
    const out = await A.db.runInTransaction(tx =>
      A.doors.mergeHandover(
        tx as never,
        { userId: B.userId, deviceId: B.deviceId },
        { doors: [far(1), far(2), far(3), genuine], holds_roster: 4 },
      ),
    );
    expect(out).toBe("merged");
    const after = (await readContact(A.db as never, B.userId))!;
    const ids = after.doors_from_peer.map(d => d.door_id);
    // MUTATION: not checked — three far-future doors push out Bob's live ones.
    expect(ids.some(id => /^[123]+$/.test(id))).toBe(false);
    expect(ids).toContain(genuine.door_id);
    expect(ids).toEqual(
      expect.arrayContaining(before.doors_from_peer.slice(0, 1).map(d => d.door_id)),
    );
    // The rest of the hand-over stood.
    expect(after.peer_holds_roster).toBe(4);
  });

  it("a door's life is judged on the server's clock: a phone 20 minutes behind accepts a genuine door", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    A.clock.serverAheadMs = 20 * 60_000;
    const serverMin = Math.floor((A.clock.now + A.clock.serverAheadMs) / 60_000);
    // Minted now on the server: 7 days from the server's minute.
    const minted = {
      door_id: "f".repeat(32),
      token: "minted.mac",
      expires_min: serverMin + 7 * 24 * 60,
    };
    await A.db.runInTransaction(tx =>
      A.doors.mergeHandover(
        tx as never,
        { userId: B.userId, deviceId: B.deviceId },
        { doors: [minted] },
      ),
    );
    // MUTATION: judged on the device clock — every genuine door of a lagging phone is dropped.
    expect(
      (await readContact(A.db as never, B.userId))!.doors_from_peer.map(d => d.door_id),
    ).toContain(minted.door_id);
    expect(
      doorOutlivesTtl(
        { expires_min: serverMin + 7 * 24 * 60 + HANDED_DOOR_FUTURE_SKEW_MIN },
        serverMin,
      ),
    ).toBe(false);
  });

  it("keeps the newest two open doors from a peer, and a closed one stays closed", () => {
    const mk = (n: number, exp: number) => ({
      door_id: n.toString(16).padStart(32, "0"),
      token: `t${n}`,
      expires_min: exp,
      issuer_device: "d",
    });
    const merged = mergeDoorsFromPeer(
      [mk(1, 100), { ...mk(2, 200), closed_at: 5 }],
      [mk(3, 300), mk(4, 400), mk(2, 200)],
      50,
    );
    expect(merged.map(d => d.token).sort()).toEqual(["t2", "t3", "t4"]);
    expect(merged.find(d => d.token === "t2")?.closed_at).toBe(5);
  });

  const door = (n: number, exp: number) => ({
    door_id: n.toString(16).padStart(32, "0"),
    token: `t${n}`,
    expires_min: exp,
    issuer_device: "d",
  });

  it("a hand-over's door tied on expiry with the held ones is kept, and asked first", () => {
    // The peer revoked the two doors it had handed (not yet known closed here) and handed a
    // replacement from the same mint batch: one expiry for all three.
    const merged = mergeDoorsFromPeer([door(1, 500), door(2, 500)], [door(3, 500)], 50);
    // MUTATION: held ranked first on the tie — the replacement is dropped on arrival.
    expect(merged.map(d => d.token)).toContain("t3");
    expect(merged.filter(d => d.closed_at === undefined)).toHaveLength(2);
    // The record is written newest statement first: the stable sort asks the replacement first.
    expect(merged[0].token).toBe("t3");
  });

  it("an incoming door is kept whatever its expiry; the other slot goes to the held door received last", () => {
    // A sibling's older pool: the replacement expires before the dead doors it replaces.
    const merged = mergeDoorsFromPeer(
      [
        { ...door(1, 600), received_at: 20 },
        { ...door(2, 700), received_at: 10 },
      ],
      [{ ...door(3, 500), received_at: 30 }],
      50,
    );
    // MUTATION (ranked by expiry): the replacement is dropped on arrival.
    expect(merged.map(d => d.token).sort()).toEqual(["t1", "t3"]);
    // A re-delivery keeps when the door was first received.
    const again = mergeDoorsFromPeer(merged, [{ ...door(1, 600), received_at: 99 }], 50);
    expect(again.find(d => d.token === "t1")?.received_at).toBe(20);
  });

  it("a tied hand-over of a door held closed does not reopen it", () => {
    const merged = mergeDoorsFromPeer(
      [{ ...door(1, 500), closed_at: 7 }, door(2, 500)],
      [door(1, 500)],
      50,
    );
    expect(merged.find(d => d.token === "t1")?.closed_at).toBe(7);
    expect(merged.filter(d => d.closed_at === undefined).map(d => d.token)).toEqual(["t2"]);
  });
});

describe("the stated door", () => {
  type HandoverPayload = {
    type?: string;
    body?: { doors?: Array<{ door_id: string }>; holds_door?: string };
    first_of_relation?: unknown;
  };
  /** The door-carrying hand-overs a party queued, oldest first (the intro door's goes apart). */
  const handovers = (p: Party): HandoverPayload[] =>
    p
      .ops("dm.control")
      .map(r => r.payload as HandoverPayload)
      .filter(h => h.type === "door.handover" && (h.body?.doors?.length ?? 0) > 0);
  const last = (p: Party) => handovers(p)[handovers(p).length - 1];
  const handedTo = async (p: Party, peer: Party) =>
    (await readContact(p.db as never, peer.userId))!.doors_to_peer;

  async function friends(): Promise<{ A: Party; B: Party }> {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    return { A, B };
  }

  it("a relation's first hand-overs (the accept, the requester's activation) are marked first-of-relation; a renewal is not", async () => {
    const { A, B } = await friends();
    expect(handovers(A)).toHaveLength(1);
    expect(handovers(B)).toHaveLength(1);
    // MUTATION (not marked): the accept is proof-forced, a second handshake on the session
    //   the request just opened.
    expect(last(A).first_of_relation).toBe(true);
    expect(last(B).first_of_relation).toBe(true);
    B.clock.now += 3 * DAY + 1;
    expect((await B.doors.handoverPass()).renewed).toBe(1);
    // MUTATION (every hand-over marked): a renewal is never judged at its seal.
    expect(last(B).first_of_relation).toBeUndefined();
  });

  it("each side names the door it holds of the other, and the other keeps the word: the acceptor's door is stated once the requester's activation arrives (check first: activated after the accept's hand-over merged)", async () => {
    const { A, B } = await friends();
    // Bob's accept hand-over names Alice's reply door (the one door of hers he holds).
    const aliceReply = (await handedTo(A, B))[0];
    expect(last(B).body?.holds_door).toBe(aliceReply.door_id);
    // MUTATION (word not kept): Alice never counts her reply door as Bob's.
    expect((await readContact(A.db as never, B.userId))!.peer_names).toEqual({
      door_id: aliceReply.door_id,
      at: A.clock.now,
    });
    expect((await A.doors.statedDoorsFor(B.userId)).map(d => d.doorId)).toEqual([
      aliceReply.door_id,
    ]);
    // Each side records what it told (`named`): no statement is owed for it.
    expect((await readContact(B.db as never, A.userId))!.named?.door_id).toBe(aliceReply.door_id);
    // Alice's activation hand-over was queued after Bob's hand-over merged (it came first in his
    // outbox): it names the door his accept handed her.
    const bobDoor = (await handedTo(B, A))[0];
    expect(last(A).body?.holds_door).toBe(bobDoor.door_id);
    expect((await readContact(B.db as never, A.userId))!.peer_names).toBeUndefined();
    await deliver(A, B);
    expect((await readContact(B.db as never, A.userId))!.peer_names).toEqual({
      door_id: bobDoor.door_id,
      at: B.clock.now,
    });
  });

  it("a renewal names the door held; the peer's newest word supersedes the older, and a word naming a door not on record counts none", async () => {
    const { A, B } = await friends();
    await deliver(A, B);
    const first = (await handedTo(B, A))[0];
    B.clock.now += 3 * DAY + 1;
    A.clock.now += 3 * DAY + 1;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    await deliver(A, B);
    expect((await readContact(B.db as never, A.userId))!.peer_names).toEqual({
      door_id: first.door_id,
      at: B.clock.now,
    });
    // A statement naming a door Bob's record never had: the word stands, no door counts, and no
    // door of Bob's record changes.
    const before = await handedTo(B, A);
    B.clock.now += 1;
    await B.db.runInTransaction(tx =>
      B.doors.mergeHandover(
        tx as never,
        { userId: A.userId, deviceId: A.deviceId },
        { doors: [], holds_door: "f".repeat(32) },
      ),
    );
    expect(await handedTo(B, A)).toEqual(before);
    // MUTATION (an older word kept over a newer): the first door still reads as stated.
    expect(await B.doors.statedDoorsFor(A.userId)).toEqual([]);
    // A door-bearing hand-over that names none says the peer holds none.
    B.clock.now += 1;
    await B.db.runInTransaction(tx =>
      B.doors.mergeHandover(
        tx as never,
        { userId: A.userId, deviceId: A.deviceId },
        {
          doors: [
            {
              door_id: "e".repeat(32),
              token: "t.mac",
              expires_min: Math.floor(B.clock.now / 60_000) + 5000,
            },
          ],
        },
      ),
    );
    expect((await readContact(B.db as never, A.userId))!.peer_names).toEqual({
      door_id: null,
      at: B.clock.now,
    });
  });

  it("a revoke-and-replace hands one door the peer has not named, under the next generation: nothing of ours is stated until it answers", async () => {
    const { A, B } = await friends();
    await deliver(A, B);
    await B.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, A.userId))!;
      await B.doors.queueHandover(
        tx as never,
        A.userId,
        await B.doors.revokeAllHandedTo(tx as never, c),
      );
    });
    const rec = (await readContact(B.db as never, A.userId))!;
    expect(rec.to_gen).toBe(1);
    expect(rec.doors_to_peer).toHaveLength(1);
    expect(rec.doors_to_peer[0].gen).toBe(1);
    expect(last(B).body?.doors?.[0].door_id).toBe(rec.doors_to_peer[0].door_id);
    // MUTATION (marked first-of-relation): its seal never proves, and Alice cannot judge it.
    expect(last(B).first_of_relation).toBeUndefined();
    // Alice's word still names the revoked door: it counts nothing.
    expect(await B.doors.statedDoorsFor(A.userId)).toEqual([]);
  });
});

describe("presence flags", () => {
  /** Put `peer`'s contact record on `p` with its Ghost Trail exception set to `exempt`. */
  const setExempt = (p: Party, peer: Party, exempt: boolean) =>
    p.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, peer.userId))!;
      await p.records.put(
        "contact",
        peer.userId,
        { ...c, exempt: { ...c.exempt, ghost_trail: exempt } },
        tx,
      );
    });
  const presenceFlags = (p: Party, from: number) =>
    p.queued.slice(from).filter(q => q.op === "door.presence-flags");

  it("follow Ghost Trail alone, an exempted contact included, door ids only", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    B.ghostTrail.on = true;
    const before = B.queued.length;
    // MUTATION: showsPresenceTo ignoring Ghost Trail → every door shown.
    expect(await B.doors.syncPresenceFlags()).toEqual({ shown: 0, hidden: 1 });
    const flags = presenceFlags(B, before);
    expect(Object.keys(flags[0].payload).sort()).toEqual(["hide", "show"]);
    await setExempt(B, A, true);
    // MUTATION: the contact's exception let through → `{ shown: 1, hidden: 0 }`.
    expect(await B.doors.syncPresenceFlags()).toEqual({ shown: 0, hidden: 1 });
    B.ghostTrail.on = false;
    expect(await B.doors.syncPresenceFlags()).toEqual({ shown: 1, hidden: 0 });
  });

  it("showsPresenceTo: Ghost Trail on hides from a plain and an exempted contact; off shows", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const shows = () =>
      B.db.runInTransaction(async tx =>
        B.doors.showsPresenceTo(tx as never, (await readContact(tx as never, A.userId))!),
      );
    B.ghostTrail.on = true;
    expect(await shows()).toBe(false);
    await setExempt(B, A, true);
    // MUTATION: `exempt.ghost_trail` let through — the exempted contact sees online and last seen.
    expect(await shows()).toBe(false);
    B.ghostTrail.on = false;
    expect(await shows()).toBe(true);
    await setExempt(B, A, false);
    expect(await shows()).toBe(true);
  });

  it("the pass after an update hides every handed door under Ghost Trail, and queues nothing without it", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    const C = makeParty("carol");
    for (const p of [A, B, C]) await goLive(p);
    await befriend(A, B);
    await befriend(C, B);
    await setExempt(B, C, true);
    const handed = async () =>
      [
        ...(await readContact(B.db as never, A.userId))!.doors_to_peer,
        ...(await readContact(B.db as never, C.userId))!.doors_to_peer,
      ]
        .map(d => d.door_id)
        .sort();
    // Ghost Trail off: every door is meant to show, nothing is queued.
    let before = B.queued.length;
    // MUTATION: the Ghost Trail check dropped → a show queued for every door.
    expect(await B.doors.syncPresenceFlags({ onlyWhileHidden: true })).toBeNull();
    expect(presenceFlags(B, before)).toEqual([]);
    // Ghost Trail on: Carol's exception counts for nothing, every door is hidden.
    B.ghostTrail.on = true;
    before = B.queued.length;
    const doors = await handed();
    expect(await B.doors.syncPresenceFlags({ onlyWhileHidden: true })).toEqual({
      shown: 0,
      hidden: doors.length,
    });
    const [flags] = presenceFlags(B, before);
    const p = flags.payload as { show: string[]; hide: string[] };
    expect(p.show).toEqual([]);
    expect([...p.hide].sort()).toEqual(doors);
  });

  it("a hand-over queues a flag only to hide its fresh door, never a no-op show", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const handOver = async () => {
      const before = B.queued.length;
      await B.db.runInTransaction(async tx => {
        const c = (await readContact(tx as never, A.userId))!;
        await B.doors.queueHandover(tx as never, A.userId, c);
      });
      return B.queued.slice(before).filter(q => q.op === "door.presence-flags");
    };
    // MUTATION (`show` queued): one budget unit a hand-over for a door already shown.
    expect(await handOver()).toEqual([]);
    B.ghostTrail.on = true;
    const hide = await handOver();
    expect(hide).toHaveLength(1);
    const p = hide[0].payload as { show: string[]; hide: string[] };
    expect(p.show).toEqual([]);
    expect(p.hide).toHaveLength(1);
  });
});

describe("the intro door and the ring key", () => {
  it("the intro door rotates once an epoch of it is spent, and the directory is republished", async () => {
    const A = makeParty("alice");
    expect(await A.doors.rotateIntroIfDue()).toBe("rotated");
    expect(await A.doors.rotateIntroIfDue()).toBe("current");
    A.clock.now += 3 * DAY + 60_000;
    expect(await A.doors.rotateIntroIfDue()).toBe("rotated");
    expect(A.mints.filter(m => m.kind === "intro")).toHaveLength(2);
    // MUTATION: no republish after a mint → a stranger's lookup finds the old door.
    expect(A.republished.n).toBe(2);
  });

  it("a sibling of the primary keeps the intro door once the held one has a day or less left", async () => {
    // Records not current: nothing, whatever the door's age.
    const cold = makeParty("carol", { primary: false, recordsCurrent: false });
    expect(await cold.doors.rotateIntroIfDue()).toBe("not-primary");
    const A = makeParty("alice", { primary: false, recordsCurrent: true });
    // None held (the primary closed past its life): minted at once.
    // MUTATION (the primary alone): the account has no intro door while the primary is closed.
    expect(await A.doors.rotateIntroIfDue()).toBe("rotated");
    // 25 hours left: the primary's turn still.
    A.clock.now += 7 * DAY - 25 * 3600_000;
    // MUTATION (the primary's threshold): a sibling mints a second intro door every epoch.
    expect(await A.doors.rotateIntroIfDue()).toBe("not-primary");
    A.clock.now += 2 * 3600_000;
    expect(await A.doors.rotateIntroIfDue()).toBe("rotated");
    expect(A.mints.filter(m => m.kind === "intro")).toHaveLength(2);
    expect(A.republished.n).toBe(2);
  });

  it("a sibling of the primary keeps the own doors once none has more than a day left", async () => {
    const cold = makeParty("carol", { primary: false, recordsCurrent: false });
    await goLive(cold);
    expect(await cold.doors.ensureOwnDoors()).toBe("not-primary");
    const A = makeParty("alice", { primary: false, recordsCurrent: true });
    await goLive(A);
    // MUTATION (the primary alone): own copies wait while the primary is closed.
    expect(await A.doors.ensureOwnDoors()).toBe("added");
    expect(await A.doors.ensureOwnDoors()).toBe("not-primary");
    const held = async () =>
      (
        JSON.parse(
          (
            A.db.raw
              .prepare(`SELECT body FROM account_records_local WHERE kind = 'own-doors'`)
              .get() as { body: string }
          ).body,
        ) as { doors: { expires_min: number }[] }
      ).doors;
    const life = Math.max(...(await held()).map(d => d.expires_min)) * 60_000 - A.clock.now;
    A.clock.now += life - 25 * 3600_000;
    expect(await A.doors.ensureOwnDoors()).toBe("not-primary");
    A.clock.now += 2 * 3600_000;
    expect(await A.doors.ensureOwnDoors()).toBe("added");
  });

  it("a sibling that leaves a duty to the primary says which and why, and does it once its records are current", async () => {
    const info = logger.info as jest.Mock;
    const opts = { primary: false, recordsCurrent: false };
    const A = makeParty("alice", opts);
    await goLive(A);
    const minted = A.mints.length;
    info.mockClear();
    const left = () =>
      info.mock.calls.filter(([msg]) => msg === "doors.duty_left").map(([, fields]) => fields);
    expect(await A.doors.rotateIntroIfDue()).toBe("not-primary");
    expect(await A.doors.ensureOwnDoors()).toBe("not-primary");
    await A.doors.handoverPass();
    expect(
      await A.doors.reachDoorlessContacts({ spare: async () => true, find: async () => null }),
    ).toEqual({ reached: 0 });
    // Nothing done: no door minted for any of them.
    expect(A.mints).toHaveLength(minted);
    // MUTATION: the silent return — a second phone that never stands in says nothing of why.
    expect(left()).toEqual([
      { duty: "intro-door", why: "records-not-current" },
      { duty: "own-doors", why: "records-not-current" },
      { duty: "handover", why: "records-not-current" },
      { duty: "doorless-lookup", why: "records-not-current" },
    ]);
    // The records current (`ACCOUNT_RECORDS_CURRENT` runs the pass): the duty is done here.
    info.mockClear();
    opts.recordsCurrent = true;
    expect(await A.doors.rotateIntroIfDue()).toBe("rotated");
    expect(await A.doors.ensureOwnDoors()).toBe("added");
    expect(left()).toEqual([]);
    // Done, and the primary's turn again: left by that name.
    expect(await A.doors.ensureOwnDoors()).toBe("not-primary");
    expect(left()).toEqual([{ duty: "own-doors", why: "not-primary" }]);
  });

  it("the hand-over carries this account's ring key for that contact, and raises its door first", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const onA = (await readContact(A.db as never, B.userId))!;
    const onB = (await readContact(B.db as never, A.userId))!;
    // The key A holds is K_ring(bob→alice) at bob's record's generation.
    // The party helper's records root for "bob" (tests/helpers/w1Party.ts).
    const expected = handedRingKey(
      new Uint8Array(32).fill("bob".length % 251),
      "alice",
      onB.generation,
    );
    // MUTATION: the key not merged — every call to Bob is RING_KEY_MISSING.
    expect(onA.peer_ring_key).toEqual(expected);
    // A door is minted silent; the hand-over that carries a key raises it as its parent row.
    const ring = B.ops("door.ring-flags")[0];
    const handover = B.ops("dm.control").find(
      r => (r.payload as { type?: string }).type === "door.handover",
    );
    // MUTATION: the raise queued after (or without) the hand-over — a key that rings a door
    // the server still holds silent.
    expect(ring).toBeDefined();
    expect(handover?.parent_outbox_id).toBe(ring?.outbox_id);
    expect((ring!.payload as { ring: string[] }).ring).toHaveLength(1);
  });

  it("a person whose calls are blocked is handed no ring key, and no door is raised", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await B.db.runInTransaction(tx =>
      B.records.put("call-block", "alice", { peer_user_id: "alice", blocked_at: 1 }, tx),
    );
    await befriend(A, B);
    // MUTATION: the key handed anyway — the blocked person rings a silent door at its budget.
    expect((await readContact(A.db as never, B.userId))!.peer_ring_key).toBeUndefined();
    expect(B.ops("door.ring-flags")).toHaveLength(0);
  });
});

describe("presence through the door", () => {
  it("writes a status, and NULL — never OFFLINE — for hidden or no door", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    // The relation laid Bob's row in as a stub (`projectDm`): whoever a DM
    // names has a row the profile sweep can ask for.
    // MUTATION: no stub from `projectDm` — the account a request came from has
    // no row, and its name is never asked for again.
    expect(
      A.db.raw
        .prepare(`SELECT profile_state, profile_version FROM users WHERE user_id = 'bob'`)
        .get(),
    ).toEqual({ profile_state: "profile-grant-missing", profile_version: null });
    let answer: unknown = { status: "ONLINE", last_seen_min: 100 };
    const poll = new PresenceByDoor({
      doors: A.doors,
      caller: { call: async () => answer as never },
      db: A.db as never,
    });
    await poll.pollOnce("bob");
    const row = () =>
      A.db.raw.prepare(`SELECT status, last_seen FROM users WHERE user_id = 'bob'`).get();
    expect(row()).toEqual({ status: "ONLINE", last_seen: new Date(100 * 60_000).toISOString() });
    answer = { status: "hidden" };
    await poll.pollOnce("bob");
    // MUTATION: hidden written as OFFLINE → a fact the device does not have.
    expect(row()).toEqual({ status: null, last_seen: null });
    expect((await poll.pollOnce("nobody")).kind).toBe("no-door");
    expect(() => readPresenceAnswer({ status: "AWAY" })).toThrow("presence-answer-malformed");
  });

  const closedEverywhere = () => {
    const asked: string[] = [];
    return {
      asked,
      call: async (d: { doorId: string }) => {
        asked.push(d.doorId);
        throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
      },
    };
  };
  const openFrom = async (A: Party, peer: string) =>
    (await readContact(A.db as never, peer))!.doors_from_peer.filter(
      d => d.closed_at === undefined,
    );

  it("a poll answered DOOR_CLOSED marks the door closed, as a deposit does, and asks the next", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const held = (await openFrom(A, "bob")).map(d => d.door_id);
    expect(held.length).toBeGreaterThan(0);
    const caller = closedEverywhere();
    const poll = new PresenceByDoor({ doors: A.doors, caller: caller as never, db: A.db as never });
    expect((await poll.pollOnce("bob")).kind).toBe("no-door");
    // Every open door asked once, each closed in the record.
    expect([...caller.asked].sort()).toEqual([...held].sort());
    // MUTATION: DOOR_CLOSED rethrown — the door stays open and is asked on every tick.
    expect(await openFrom(A, "bob")).toEqual([]);
    expect((await poll.pollOnce("bob")).kind).toBe("no-door");
    expect(caller.asked).toHaveLength(held.length);
  });

  it("a profile read answered DOOR_CLOSED marks the door closed the same way", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const held = (await openFrom(A, "bob")).length;
    const caller = closedEverywhere();
    const profiles = new DoorProfiles({ doors: A.doors, caller: caller as never });
    expect(await profiles.read("bob")).toEqual({ kind: "no-door" });
    expect(caller.asked).toHaveLength(held);
    expect(await openFrom(A, "bob")).toEqual([]);
  });

  it("any other failure of a door read is thrown as it came, the door kept open", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const before = await openFrom(A, "bob");
    const poll = new PresenceByDoor({
      doors: A.doors,
      caller: {
        call: async () => {
          throw new RpcError({ code: "RATE_LIMITED", message: "slow", retryable: true });
        },
      },
      db: A.db as never,
    });
    await expect(poll.pollOnce("bob")).rejects.toThrow();
    expect(await openFrom(A, "bob")).toEqual(before);
  });
});

describe("the directory's door reads (C5's IntroDoorReader / UsernameTagReader)", () => {
  it("first contact reads keys and profile on the intro door with ONE intro token", async () => {
    const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const token = { keyEpoch: 1, nonce: new Uint8Array(32), output: new Uint8Array(64) };
    let taken = 0;
    const reader = makeIntroDoorReader({
      caller: {
        callWithToken: async (_t, op, payload) => {
          calls.push({ op, payload });
          return (op === "door.keys" ? { user_id: "bob", roster: [] } : { tier: "VIP" }) as never;
        },
      },
      introTokens: {
        take: async () => {
          taken++;
          return token as never;
        },
      },
      roster: {
        verifyServed: async () => ({ userId: "bob", rosterVersion: 1, identityKeyOf: () => null }),
      },
    });
    const answer = await reader.read("intro-token");
    expect(answer.userId).toBe("bob");
    expect(answer.tier).toBe("VIP");
    // MUTATION: a second token taken for door.profile → a first contact costs two.
    expect(taken).toBe(1);
    expect(calls.map(c => c.op)).toEqual(["door.keys", "door.profile"]);
    expect(calls[0].payload.intro_token).toEqual(calls[1].payload.intro_token);
  });

  it("a contact's username tag is read on its contact door; no door is said by name", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    await befriend(A, B);
    const tag = "a".repeat(64);
    const reader = makeUsernameTagReader({
      profiles: new DoorProfiles({
        doors: A.doors,
        caller: {
          call: async () =>
            ({ profile: { user_id: "bob" }, tier: null, username_tag: tag }) as never,
        },
      }),
    });
    expect(await reader.usernameTagOf("bob")).toBe(tag);
    await expect(reader.usernameTagOf("nobody")).rejects.toThrow("NO_DOOR_TO_ASK");
  });
});
