/**
 * The admin signing key of a private group must be one installed at or after the last moment
 * someone entitled to it stopped being entitled: an admin who left, was removed or demoted, or
 * a manager's device that was revoked. The applier marks that moment (`admin_stale_rev`); a
 * rotation is owed while it is above the admin chain's last link, so it clears itself wherever
 * the rotation lands, and it is never owed twice.
 *
 * REAL: the group log world (`groupLogWorld.ts`). An older build's device is the same device with
 * its mark taken away (`admin_stale_rev` NULL): exactly what an applier that never marks holds,
 * so its builder keeps the key as the old one did.
 */
import { adminRotationOwed, type LogState } from "@/infrastructure/grouplog/GroupLogStore";
import { managerLost } from "@/infrastructure/grouplog/GroupLogApplier";
import type { GroupStateLinkV4Fields } from "@/data/crypto/v2/groupStateV4";
import { hexOf } from "@/data/crypto/v2/glogWire";
import { CONV, World, accountOf, type User } from "../helpers/groupLogWorld";

async function join(w: World, user: User): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

async function promote(w: World, user: User): Promise<void> {
  await w.role("own", user, "ADMIN");
  await w.quiesce();
}

/** The owner, admins `adm` and `m2`, and a plain member `m1`. */
async function group(): Promise<World> {
  const w = new World();
  await w.create();
  await join(w, "adm");
  await promote(w, "adm");
  await join(w, "m1");
  await join(w, "m2");
  await promote(w, "m2");
  return w;
}

async function state(w: World, user: User): Promise<LogState> {
  const d = w.devices.get(user)!;
  return (await d.db.runInTransaction(tx => d.store.load(CONV, tx)))!;
}

/** Every rekey (an entry with a set) the log holds above `rev`, as the owner applied them. */
async function setsAbove(w: World, rev: number): Promise<number[]> {
  const rows = await w.devices.get("own")!.db.getAll<{
    rev: number;
  }>(`SELECT rev FROM group_log_entries WHERE conversation_id = ? AND has_set = 1 AND rev > ? ORDER BY rev`, [CONV, rev]);
  return rows.map(r => r.rev);
}

const lastAdminRev = (s: LogState) => s.adminChain[s.adminChain.length - 1].rev;
const membershipOwed = (w: World, user: User, rev: number) =>
  w.devices
    .get(user)!
    .reports.flatMap(r => r.rekeyOwed)
    .filter(o => o.cause === "membership" && o.afterRev >= rev);

/** Let every queued rekey's wait pass, and everything settle. */
async function settle(w: World): Promise<void> {
  for (let i = 0; i < 3; i++) {
    w.tick(6 * 60_000);
    await w.quiesce();
  }
}

/** An older build's device: its applier never marks, so it holds no mark. */
async function asOlderBuild(w: World, user: User): Promise<void> {
  await w.devices
    .get(user)!
    .db.execute(`UPDATE group_logs SET admin_stale_rev = NULL WHERE conversation_id = ?`, [CONV]);
}

describe("the admin key does not outlive a manager's entitlement", () => {
  it("the rekey after an admin's leave installs a new admin key, and the old key signs nothing the readers accept after it", async () => {
    const w = await group();
    const before = await state(w, "own");
    await w.enqueue("adm", { kind: "leave" });
    await w.pump("adm");
    await w.read("own");
    const leaveRev = await w.tailOf("own");
    await settle(w);
    const after = await state(w, "own");
    // MUTATION: `rotateAdmin` from the entry's own diff only — the rekey after the leave keeps
    //   the key the departed admin holds, and a set it signs is still followed.
    expect(lastAdminRev(after)).toBeGreaterThan(leaveRev);
    expect(hexOf(after.adminPub!)).not.toBe(hexOf(before.adminPub!));
    expect(adminRotationOwed(after)).toBe(false);
    // Every reader verifies admin ops under the new key: the old one authorises nothing more.
    for (const u of ["m1", "m2"] as const) {
      expect(hexOf((await state(w, u)).adminPub!)).toBe(hexOf(after.adminPub!));
    }
    // One rekey followed the leave, not a train of them.
    expect(await setsAbove(w, leaveRev)).toHaveLength(1);
  });

  it("a removal of an admin rotates once, in its own entry, and owes nothing more", async () => {
    const w = await group();
    await w.enqueue("own", { kind: "remove", userIds: [accountOf("adm")], ban: false });
    await w.quiesce();
    const removalRev = await w.tailOf("own");
    await settle(w);
    const s = await state(w, "own");
    expect(s.adminStaleRev).toBe(removalRev);
    expect(lastAdminRev(s)).toBe(removalRev);
    // MUTATION: `>=` in `adminRotationOwed` — the entry that rotated in itself owes another
    //   rotation, and every admin device rekeys again and again.
    expect(adminRotationOwed(s)).toBe(false);
    expect(await setsAbove(w, removalRev)).toEqual([]);
    for (const u of ["own", "m2"] as const) expect(membershipOwed(w, u, removalRev)).toEqual([]);
  });

  it("after a rekey that did not rotate, an admin device owes one more, and only one", async () => {
    const w = await group();
    await w.enqueue("m2", { kind: "leave" });
    await w.pump("m2");
    for (const u of ["own", "adm"] as const) await w.read(u);
    const leaveRev = await w.tailOf("own");
    // The admin on an older build rekeys first, keeping the key.
    await asOlderBuild(w, "adm");
    await w.enqueue("adm", { kind: "rekey", cause: "leave", afterRev: leaveRev });
    await w.pump("adm");
    const keptPub = hexOf((await state(w, "adm")).adminPub!);
    await w.read("own");
    const oldRekeyRev = await w.tailOf("own");
    expect(oldRekeyRev).toBe(leaveRev + 1);
    expect(hexOf((await state(w, "own")).adminPub!)).toBe(keptPub);
    // MUTATION: the extra duty dropped — the departed admin's key stands after the old rekey.
    expect(membershipOwed(w, "own", oldRekeyRev)).toEqual([
      expect.objectContaining({ afterRev: oldRekeyRev }),
    ]);
    await settle(w);
    const rotations = (await state(w, "own")).adminChain.filter(l => l.rev > leaveRev);
    expect(rotations).toHaveLength(1);
    // MUTATION (the loop): one more owed after the rotating rekey too — an endless train.
    expect(await setsAbove(w, oldRekeyRev)).toHaveLength(1);
    expect(membershipOwed(w, "own", oldRekeyRev + 1)).toEqual([]);
    expect(adminRotationOwed(await state(w, "own"))).toBe(false);
    // A reader on the previous behaviour applied the rotating rekey as valid: the same head.
    const adm = await state(w, "adm");
    expect(hexOf(adm.head!.hash)).toBe(hexOf((await state(w, "own")).head!.hash));
    expect(hexOf(adm.adminPub!)).not.toBe(keptPub);
    const verdict = await w.devices
      .get("adm")!
      .db.get<{ verdict: string }>(
        `SELECT verdict FROM group_log_entries WHERE conversation_id = ? AND rev = ?`,
        [CONV, rotations[0].rev],
      );
    expect(verdict?.verdict).toBe("applied");
  });

  it("a rekey intent is not dropped as unneeded while a rotation is owed", async () => {
    const w = await group();
    await w.enqueue("m2", { kind: "leave" });
    await w.pump("m2");
    for (const u of ["own", "adm"] as const) await w.read(u);
    const leaveRev = await w.tailOf("own");
    await asOlderBuild(w, "adm");
    await w.enqueue("adm", { kind: "rekey", cause: "leave", afterRev: leaveRev });
    await w.pump("adm");
    await w.read("own");
    const own = w.devices.get("own")!;
    const built = await own.db.runInTransaction(tx =>
      own.builder.build(CONV, { kind: "rekey", cause: "leave", afterRev: leaveRev }, "probe", tx),
    );
    // MUTATION: dropped on `has_set` alone — the older build's rekey answers the rotation too.
    expect(built.kind).toBe("built");
  });

  it("a manager's keys entry after a revocation marks the rotation; a plain member's does not", async () => {
    const w = await group();
    const start = await w.tailOf("own");
    await w.revokeSibling("m1");
    await settle(w);
    const afterMember = await state(w, "own");
    expect(afterMember.adminStaleRev === null || afterMember.adminStaleRev <= start).toBe(true);
    expect(afterMember.adminChain.filter(l => l.rev > start)).toEqual([]);
    const mid = await w.tailOf("own");
    await w.revokeSibling("adm");
    await settle(w);
    const s = await state(w, "own");
    // MUTATION: not marked — the revoked admin device keeps a key the server still follows.
    expect(s.adminStaleRev).toBeGreaterThan(mid);
    expect(lastAdminRev(s)).toBeGreaterThan(s.adminStaleRev!);
    expect(adminRotationOwed(s)).toBe(false);
  });

  it("a transfer of ownership marks nothing; a manager gone does", () => {
    const m = (userId: string, role: "OWNER" | "ADMIN" | "MEMBER") => ({
      userId,
      accountPublicKey: new Uint8Array(32),
      role,
      status: "ACCEPTED" as const,
      joinedAtSeq: 1,
    });
    const link = (members: ReturnType<typeof m>[]) =>
      ({ members }) as unknown as GroupStateLinkV4Fields;
    const before = link([m("o", "OWNER"), m("a", "ADMIN"), m("x", "MEMBER")]);
    // MUTATION: a role change read as a departure — every transfer owes an extra rotation.
    expect(managerLost(before, link([m("o", "ADMIN"), m("a", "OWNER"), m("x", "MEMBER")]))).toBe(
      false,
    );
    expect(managerLost(before, link([m("o", "OWNER"), m("a", "ADMIN"), m("x", "ADMIN")]))).toBe(
      false,
    );
    expect(managerLost(before, link([m("o", "OWNER"), m("x", "MEMBER")]))).toBe(true);
    expect(managerLost(before, link([m("o", "OWNER"), m("a", "MEMBER"), m("x", "MEMBER")]))).toBe(
      true,
    );
  });

  it("the owner's root entry rotates in itself and leaves nothing owed", async () => {
    const w = await group();
    // A mark with no rotation after it (what the one-off pass for owned groups lays).
    const tail = await w.tailOf("own");
    await w.devices
      .get("own")!
      .db.execute(`UPDATE group_logs SET admin_stale_rev = ? WHERE conversation_id = ?`, [
        tail,
        CONV,
      ]);
    expect(adminRotationOwed(await state(w, "own"))).toBe(true);
    await w.root([]);
    await settle(w);
    const s = await state(w, "own");
    expect(adminRotationOwed(s)).toBe(false);
    // The root entry is the one rotation; nothing follows it.
    const sets = await setsAbove(w, tail);
    expect(sets).toHaveLength(1);
    expect(lastAdminRev(s)).toBe(sets[0]);
  });
});
