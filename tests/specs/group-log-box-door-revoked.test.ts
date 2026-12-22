/**
 * A door box whose door was revoked is no box.
 *
 * A's new linked iPhone sent three messages to a private group with B. B read the page that moved
 * A's keys, revoked every door it had handed A (`rehandAfterRevocation`) and, holding no live door
 * from A, left A to "a box at the next slot write". The box already in the log carried the door
 * just revoked, yet counted as fresh (this generation, younger than the door epoch): no box
 * replaced it until B's own rekey moved the set, minutes later, and B could not wake A.
 *
 * A box is fresh only while its own door is still live on the pair's record (`handedDoorLive`).
 */
import { emptyReport } from "@/infrastructure/grouplog/GroupLogApplier";
import { CONV, World, accountOf } from "../helpers/groupLogWorld";

async function connectedGroup(): Promise<World> {
  const w = new World();
  await w.create();
  await w.quiesce();
  await w.invite("own", "m1");
  await w.quiesce();
  expect(await w.deliver("m1")).toBe(true);
  await w.accept("m1");
  await w.quiesce();
  return w;
}

/** B (`own`) holds no live door from A (`m1`), and has put A a door box in this generation. */
async function boxedButUnreached(w: World): Promise<string> {
  for (const d of w.doors.doors.values())
    if (d.issuer === "m1" && d.holder === "own") d.revoked = true;
  const own = w.devices.get("own")!;
  await own.reach.pass(CONV, { writeSlot: false });
  const box = await boxFor(w);
  expect(box).not.toBeNull();
  // Fresh and live: a second pass owes no box.
  expect((await own.reach.pass(CONV, { writeSlot: false })).boxesPut).toBe(0);
  return box!;
}

async function boxFor(w: World): Promise<string | null> {
  const own = w.devices.get("own")!;
  const boxes = await own.db.runInTransaction(tx => own.store.boxes(CONV, tx));
  return boxes.find(b => b.accountId === accountOf("m1") && b.kind === "door")?.doorId ?? null;
}

describe("a door box whose door was revoked", () => {
  it("is put again at the next pass, through a door that is live", async () => {
    const w = await connectedGroup();
    const revoked = await boxedButUnreached(w);
    // A's revocation re-handed by B: every door B handed A revoked, none handed over (no door from A).
    w.doors.revokeHanded("own", "m1");
    const r = await w.devices.get("own")!.reach.pass(CONV, { writeSlot: false });
    // MUTATION (`fresh` does not ask the door): boxesPut 0 — A waits for B's next rekey. B is
    // the owner, so its rejoin box for A (a door of B's too, revoked with the rest) goes again.
    expect(r.boxesPut).toBe(2);
    expect(r.boxesFor).toEqual([
      { accountId: accountOf("m1"), kind: "door" },
      { accountId: accountOf("m1"), kind: "rejoin" },
    ]);
    const now = await boxFor(w);
    expect(now).not.toBe(revoked);
    expect(w.doors.live(w.doors.doors.get(now!)!)).toBe(true);
  });

  it("is replaced by the pass the keys change runs, in the same run (the page's duties)", async () => {
    const w = await connectedGroup();
    const revoked = await boxedButUnreached(w);
    const own = w.devices.get("own")!;
    const tail = await w.tailOf("own");
    await own.runtime.afterReport(CONV, {
      ...emptyReport(),
      keysChanged: [
        { userId: accountOf("m1"), rev: tail, shrank: true, rosterVersion: 2, deviceIds: ["d1"] },
      ],
    });
    const now = await boxFor(w);
    // MUTATION (`fresh` does not ask the door): the box still carries the revoked door.
    expect(now).not.toBe(revoked);
    expect(w.doors.live(w.doors.doors.get(revoked)!)).toBe(false);
    expect(w.doors.live(w.doors.doors.get(now!)!)).toBe(true);
    // And A opens it: its pass adopts B's door.
    const r = await w.devices.get("m1")!.reach.pass(CONV, { writeSlot: false });
    expect(r.doorsAdopted).toEqual([accountOf("own")]);
  });
});

describe("a sender's group copy waiting for a door", () => {
  it("asks one reach pass, which opens the co-member's box and adopts its door", async () => {
    const w = await connectedGroup();
    // A (`m1`) holds no live door from B (`own`): B's revocation re-handed, a box put for A.
    for (const d of w.doors.doors.values())
      if (d.issuer === "own" && d.holder === "m1") d.revoked = true;
    for (const d of w.doors.doors.values())
      if (d.issuer === "m1" && d.holder === "own") d.revoked = true;
    await w.devices.get("own")!.reach.pass(CONV, { writeSlot: false });
    expect(w.doors.heldFrom("m1", "own")).toBe(false);
    const m1 = w.devices.get("m1")!;
    const pass = jest.spyOn(m1.reach, "pass");
    // The copy of A's send to B goes to wait: one pass (concurrent asks join it, `reachNow`).
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    // MUTATION (never asked): A holds no door from B until its next boot reads the box.
    expect(w.doors.heldFrom("m1", "own")).toBe(true);
    expect(pass).toHaveBeenCalledTimes(1);
    // A door held now: a later wait asks nothing of the group.
    pass.mockClear();
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    expect(pass).not.toHaveBeenCalled();
  });

  it("reaches every live group that lists the co-member, not only one", async () => {
    const w = await connectedGroup();
    for (const d of w.doors.doors.values())
      if (d.issuer === "own" && d.holder === "m1") d.revoked = true;
    const m1 = w.devices.get("m1")!;
    const OTHER = "0b7a4c1e-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
    const load = m1.store.load.bind(m1.store);
    jest.spyOn(m1.store, "liveConversations").mockResolvedValue([CONV, OTHER]);
    jest
      .spyOn(m1.store, "load")
      .mockImplementation((conv, tx) => load(conv === OTHER ? CONV : conv, tx));
    const passOf = m1.reach.pass.bind(m1.reach);
    const pass = jest.spyOn(m1.reach, "pass").mockImplementation(async (conv, opts) =>
      conv === OTHER
        ? {
            slotWritten: false,
            boxesPut: 0,
            boxesFor: [],
            woken: [],
            doorsAdopted: [],
            slots: [],
            keysRevoked: [],
            refused: [],
            settled: true,
            indexMarks: { marks: [], slotIndexRead: false, boxIndexRead: false },
            epoch: 0,
          }
        : passOf(conv, opts),
    );
    await m1.runtime.reachForAwaitingCopy(accountOf("own"));
    // MUTATION (one group only): a box the co-member put in the pair's other group is never read.
    expect(pass.mock.calls.map(c => c[0]).sort()).toEqual([CONV, OTHER].sort());
  });

  it("asks nothing for a user the group does not list as an accepted member", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const pass = jest.spyOn(m1.reach, "pass");
    await m1.runtime.reachForAwaitingCopy(accountOf("m3"));
    expect(pass).not.toHaveBeenCalled();
  });
});

describe("the box rule reads the stated door", () => {
  it("a co-member that named no door of ours keeps its door box owed; once it names one, the box goes", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    // Both roads held on record; m1 has named none of ours (`roads().to` false).
    let stated = false;
    const roads = jest
      .spyOn(own.peers, "roads")
      .mockImplementation(async () => ({ from: true, to: stated, handing: false }));
    const r = await own.reach.pass(CONV, { writeSlot: false });
    // MUTATION (the record alone): no box, and a co-member that cannot open our hand-over has no
    //   road left to this account.
    expect(r.boxesFor).toContainEqual({ accountId: accountOf("m1"), kind: "door" });
    expect(await boxFor(w)).not.toBeNull();
    // A renewal in flight beside it changes nothing: the box is fresh, not put again.
    expect((await own.reach.pass(CONV, { writeSlot: false })).boxesPut).toBe(0);
    stated = true;
    await own.reach.pass(CONV, { writeSlot: false });
    expect(await boxFor(w)).toBeNull();
    // One read of the pair per member per pass.
    const perPass = roads.mock.calls.filter(c => c[0] === accountOf("m1")).length;
    expect(perPass).toBe(3);
  });

  it("a hand-over on its way to the member stands in for the box; the own roster is read once per reach", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    let handing = true;
    jest
      .spyOn(own.peers, "roads")
      .mockImplementation(async () => ({ from: true, to: false, handing }));
    const ownReads = jest.spyOn(own.peers, "ownStandingDevices");
    const r = await own.reach.pass(CONV, { writeSlot: false });
    // MUTATION (`handing` not asked): a box beside every co-member's forced hand-over.
    expect(r.boxesFor).not.toContainEqual({ accountId: accountOf("m1"), kind: "door" });
    expect(await boxFor(w)).toBeNull();
    // MUTATION (read per member): the own roster read once for every member of the group.
    expect(ownReads).toHaveBeenCalledTimes(1);
    // The hand-over went stale unopened (or was refused): the box is owed again.
    handing = false;
    const again = await own.reach.pass(CONV, { writeSlot: false });
    expect(again.boxesFor).toContainEqual({ accountId: accountOf("m1"), kind: "door" });
  });

  it("the reach's transaction reads no outbox", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    jest
      .spyOn(own.peers, "roads")
      .mockImplementation(async () => ({ from: true, to: false, handing: false }));
    const sql: string[] = [];
    const run = own.db.runInTransaction.bind(own.db);
    jest.spyOn(own.db, "runInTransaction").mockImplementation((work => {
      return run(tx => {
        const spy = new Proxy(tx, {
          get(target, prop, recv) {
            const v = Reflect.get(target, prop, recv);
            if (typeof v !== "function") return v;
            return (...args: unknown[]) => {
              if (typeof args[0] === "string") sql.push(args[0]);
              return v.apply(target, args);
            };
          },
        });
        return work(spy);
      });
    }) as typeof own.db.runInTransaction);
    await own.reach.writeBoxes(CONV);
    expect(sql.length).toBeGreaterThan(0);
    // MUTATION (F3b/G2's outbox scans kept): a json_each over the outbox per member, per pass.
    expect(sql.filter(q => /\boutbox\b/i.test(q))).toEqual([]);
  });
});
