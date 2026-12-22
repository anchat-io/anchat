/**
 * A member's slot in a private group is written again when the profile key it
 * carries moved — its profile key rotated, or a block inside the group moved the
 * tier — and not only when the group's member set moves.
 *
 * The group log is the real one (reader, applier, reach, runtime) over the server
 * double; what the slot carries is the world's (`slotProfiles`), standing for
 * `ProfileDistribution.slotProfile`, whose own rules are in
 * group-slot-profile-tier.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@/infrastructure/logger";
import type { Tx } from "@/infrastructure/db";
import { CONV, World, accountOf, type Device } from "../helpers/groupLogWorld";

const enc = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

async function connectedGroup(): Promise<World> {
  const w = new World();
  await w.create();
  await w.quiesce();
  await w.invite("own", "m1");
  await w.quiesce();
  expect(await w.deliver("m1")).toBe(true);
  await w.accept("m1");
  await w.quiesce();
  // Every member's slot of the current generation is written and read.
  await w.reachAll(true);
  await w.reachAll(false);
  return w;
}

const mySlot = (d: Device) =>
  d.db.raw
    .prepare(
      `SELECT set_gen, put_count, slot_n, profile_stamp FROM group_log_my_slot
        WHERE conversation_id = ? ORDER BY set_gen DESC LIMIT 1`,
    )
    .get(CONV) as {
    set_gen: number;
    put_count: number;
    slot_n: number;
    profile_stamp: string | null;
  };

/** The profile of `m1` that `own` last took from an accepted slot. */
const lastSeenByOwn = (w: World) =>
  w.peerProfiles.filter(p => p.user === "own" && p.accountId === accountOf("m1")).pop();

beforeEach(() => {
  for (const m of ["log", "info", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe("the slot records what it carries", () => {
  it("a written slot holds the stamp of its profile, and is not stale while that stands", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    expect(mySlot(m1).profile_stamp).toBe("first");
    // MUTATION: the stamp not recorded — the slot is stale at every pass.
    expect(await m1.reach.slotStale(CONV)).toBe(false);
    expect(text(lastSeenByOwn(w)!.profile)).toBe("profile:m1");
  });

  it("a slot written before its stamp was recorded is stale once, and not after its rewrite", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    m1.db.raw.prepare(`UPDATE group_log_my_slot SET profile_stamp = NULL`).run();
    expect(await m1.reach.slotStale(CONV)).toBe(true);
    await m1.runtime.rewriteStaleSlots("first-pass");
    expect(mySlot(m1).profile_stamp).toBe("first");
    expect(await m1.reach.slotStale(CONV)).toBe(false);
  });

  it("a generation this device can write in and has no slot of its own for is owed one; a log it cannot write in owes nothing", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    // The set move's write waited, or was lost: no row of this device's for the generation.
    m1.db.raw.prepare(`DELETE FROM group_log_my_slot`).run();
    // MUTATION: not stale — a write that waited for the standing slot is never tried again.
    expect(await m1.reach.slotStale(CONV)).toBe(true);
    await m1.runtime.rewriteStaleSlots("daily");
    expect(mySlot(m1).profile_stamp).toBe("first");
    expect(await m1.reach.slotStale(CONV)).toBe(false);
    // No log this device could write a slot in: nothing is owed by it.
    m1.db.raw.prepare(`DELETE FROM group_log_my_slot`).run();
    jest.spyOn(m1.store, "load").mockResolvedValue(null);
    expect(await m1.reach.slotStale(CONV)).toBe(false);
  });
});

describe("a profile key that moved is written into the slot again", () => {
  it("the rewrite goes out inside the same generation, and the co-member takes the new key from it", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    const before = mySlot(m1);
    // m1's profile key rotated: what its slot would carry is no longer what it carries.
    w.slotProfiles.set(accountOf("m1"), { bytes: enc("m1 at epoch 2"), stamp: "1:2" });
    expect(await m1.reach.slotStale(CONV)).toBe(true);

    await m1.runtime.rewriteStaleSlots("profile-rotated");
    const after = mySlot(m1);
    // MUTATION: `rewriteStaleSlots` not run on a rotation — the slot keeps the old key.
    expect(after.profile_stamp).toBe("1:2");
    // An ordinary slot write: the same generation, the next put, the next slot_seq.
    expect(after.set_gen).toBe(before.set_gen);
    expect(after.put_count).toBe(before.put_count + 1);
    expect(after.slot_n).toBe(before.slot_n + 1);
    expect(await m1.reach.slotStale(CONV)).toBe(false);

    // The co-member reads the slot that moved and accepts it as it accepts any newer slot.
    const read = await own.reach.pass(CONV, { writeSlot: false });
    expect(read.slots).toContainEqual({ accountId: accountOf("m1"), verdict: "accepted" });
    expect(text(lastSeenByOwn(w)!.profile)).toBe("m1 at epoch 2");
  });

  it("a block that moved the tier is written the same way, and lifted, written back", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const own = w.devices.get("own")!;
    // Same epoch, the card tier: a block lies inside the group.
    w.slotProfiles.set(accountOf("m1"), { bytes: enc("m1 card"), stamp: "2:1" });
    await m1.runtime.rewriteStaleSlots("blocks");
    expect(mySlot(m1).profile_stamp).toBe("2:1");
    await own.reach.pass(CONV, { writeSlot: false });
    expect(text(lastSeenByOwn(w)!.profile)).toBe("m1 card");
    // The block is lifted.
    w.slotProfiles.set(accountOf("m1"), { bytes: enc("m1 full"), stamp: "1:1" });
    await m1.runtime.rewriteStaleSlots("blocks");
    expect(mySlot(m1).profile_stamp).toBe("1:1");
    await own.reach.pass(CONV, { writeSlot: false });
    expect(text(lastSeenByOwn(w)!.profile)).toBe("m1 full");
  });

  it("a slot that already says it is not written again: one local read, no pass", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const before = mySlot(m1);
    const pass = jest.spyOn(m1.reach, "pass");
    const put = jest.spyOn(w.double, "slotPut");
    await m1.runtime.rewriteStaleSlots("blocks");
    await m1.runtime.rewriteStaleSlots("profile-rotated");
    // MUTATION: every live group written on every event — a block anywhere rewrites
    // the slot of every group this account is in.
    expect(pass).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(mySlot(m1)).toEqual(before);
  });

  it("the daily pass writes a slot whose event was lost, and leaves a current one alone", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const pass = jest.spyOn(m1.reach, "pass");
    await m1.runtime.daily(CONV);
    expect(pass).toHaveBeenLastCalledWith(CONV, { writeSlot: false });
    // The key rotated while the app was closed: no event ever said so.
    w.slotProfiles.set(accountOf("m1"), { bytes: enc("m1 at epoch 2"), stamp: "1:2" });
    await m1.runtime.daily(CONV);
    // MUTATION: the daily pass never asks — a rotation whose event was lost leaves
    // the slot on the old key until the member set next moves.
    expect(pass).toHaveBeenLastCalledWith(CONV, { writeSlot: true });
    expect(mySlot(m1).profile_stamp).toBe("1:2");
  });

  it("a daily pass whose question cannot be answered still runs, the slot left as it is", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const pass = jest.spyOn(m1.reach, "pass");
    // The profile root cannot be read now (the phone is locked).
    jest.spyOn(m1.reach, "slotStale").mockRejectedValue(new Error("the key store is locked"));
    // MUTATION: thrown — the day's boxes and slots are not read at all.
    await expect(m1.runtime.daily(CONV)).resolves.toBe("read");
    expect(pass).toHaveBeenLastCalledWith(CONV, { writeSlot: false });
    expect(warn).toHaveBeenCalledWith("glog.slot_stale_unread", {
      conversation_id: CONV,
      error: "the key store is locked",
    });
  });

  it("one group's failure is said by name and does not stop the others", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    const OTHER = "0b7a4c1e-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(m1.store, "liveConversations").mockResolvedValue([OTHER, CONV]);
    const stale = m1.reach.slotStale.bind(m1.reach);
    jest.spyOn(m1.reach, "slotStale").mockImplementation(async conv => {
      if (conv === OTHER) throw new Error("that group's rows are unreadable");
      return stale(conv);
    });
    w.slotProfiles.set(accountOf("m1"), { bytes: enc("m1 at epoch 2"), stamp: "1:2" });
    await expect(m1.runtime.rewriteStaleSlots("profile-rotated")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("glog.slot_rewrite_failed", {
      conversation_id: OTHER,
      reason: "profile-rotated",
      error: "that group's rows are unreadable",
    });
    // MUTATION: the first failure thrown — the groups after it keep the old key.
    expect(mySlot(m1).profile_stamp).toBe("1:2");
  });

  it("the stamp is read from this device's rows alone: no transaction is open across the profile read", async () => {
    const w = await connectedGroup();
    const m1 = w.devices.get("m1")!;
    let open = 0;
    const run = m1.db.runInTransaction.bind(m1.db);
    jest.spyOn(m1.db, "runInTransaction").mockImplementation((async (
      fn: (tx: Tx) => Promise<unknown>,
    ) => {
      open += 1;
      try {
        return await run(fn as never);
      } finally {
        open -= 1;
      }
    }) as never);
    const seen: number[] = [];
    const held = w.slotProfiles.get.bind(w.slotProfiles);
    jest.spyOn(w.slotProfiles, "get").mockImplementation(account => {
      seen.push(open);
      return held(account);
    });
    await m1.reach.slotStale(CONV);
    // The profile port reads the database on its own turn (a fresh read): asked
    // inside a transaction it would wait on that very transaction.
    expect(seen).toEqual([0]);
  });
});

describe("the wiring", () => {
  const flat = (p: string) =>
    readFileSync(join(__dirname, "..", "..", "src", ...p.split("/")), "utf8").replace(/\s+/g, " ");
  const root = flat("infrastructure/CompositionRoot.ts");

  it("the slot's profile is asked per group", () => {
    expect(root).toContain("profile: conv => profileDistribution.slotProfile(conv),");
  });

  it("a rotation landing here, a sibling's new root and a block changing each ask for the stale slots", () => {
    // MUTATION: a trigger dropped — the slot keeps what it said until the set moves
    // or the daily pass runs.
    expect(root).toContain('if (e.rotated) rewriteStaleGroupSlots?.("profile-rotated");');
    expect(root).toContain('rewriteStaleGroupSlots?.("root-arrived");');
    expect(root).toContain(
      'emitter.on(`blocked_changed:${opts.currentUserId}`, () => rewriteStaleGroupSlots?.("blocks"), ),',
    );
    expect(root).toContain("() => stack.runtime.rewriteStaleSlots(reason),");
    // Unset when the group log stops: nothing is asked of a stopped runtime.
    expect(root).toContain("rewriteStaleGroupSlots = null;");
  });

  it("the daily pass asks the same question of the device's own rows", () => {
    const runtime = flat("infrastructure/grouplog/GroupLogRuntime.ts");
    expect(runtime).toContain("const stale = await this.slotStaleForDaily(conv);");
    expect(runtime).toContain('await this.reachNow(conv, "daily", stale);');
  });
});
