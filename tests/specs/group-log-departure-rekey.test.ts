/**
 * A departure that carries no set (a leave, a decline) leaves the departed account holding the
 * generation's keys until a rekey. Every admin device owes that rekey whenever its own set index
 * says the account holds a wrap of the generation in force, whatever the entry's flags say: the
 * flag is the leaver's to write, and a modified client leaves it out.
 *
 * REAL: the group log world (`groupLogWorld.ts`: applier, builder, writer, runtime over the TS
 * double of the server). The modified client is the real builder whose clear has its
 * `ends_self` taken out before the entry is assembled (what the old rule trusted).
 */
import * as glogWire from "@/data/crypto/v2/glogWire";
import type { GroupLogApplyReport } from "@/infrastructure/grouplog/GroupLogApplier";
import { accountOf, CONV, World, type User } from "../helpers/groupLogWorld";

/** While set, every entry this test's builders assemble carries no `ends_self`. */
let flagless = false;
const realAssemble = glogWire.assembleEntry;

beforeEach(() => {
  flagless = false;
  jest.spyOn(glogWire, "assembleEntry").mockImplementation(i => {
    if (!flagless || !i.clear.endsSelf) return realAssemble(i);
    const { endsSelf: _dropped, ...clear } = i.clear;
    void _dropped;
    return realAssemble({ ...i, clear });
  });
});
afterEach(() => jest.restoreAllMocks());

async function join(w: World, user: User): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

/** The owner, an admin (`adm`) and a plain member (`m1`). */
async function group(): Promise<World> {
  const w = new World();
  await w.create();
  await join(w, "adm");
  await w.role("own", "adm", "ADMIN");
  await w.quiesce();
  await join(w, "m1");
  return w;
}

const owedOf = (w: World, user: User): GroupLogApplyReport["rekeyOwed"] =>
  w.devices.get(user)!.reports.flatMap(r => r.rekeyOwed);

async function setGenOf(w: World): Promise<number> {
  const own = w.devices.get("own")!;
  return (await own.db.runInTransaction(tx => own.store.load(CONV, tx)))!.setGen!;
}

async function tail(w: World, user: User): Promise<number> {
  return w.tailOf(user);
}

/** The rev of the entry the departure landed at, read from the owner's applied entries. */
async function departureRev(w: World, user: User): Promise<number> {
  const own = w.devices.get("own")!;
  const rows = await own.db.getAll<{
    rev: number;
    link_kind: string | null;
    author_user_id: string | null;
  }>(
    `SELECT rev, link_kind, author_user_id FROM group_log_entries WHERE conversation_id = ? ORDER BY rev`,
    [CONV],
  );
  const hit = rows.reverse().find(r => r.author_user_id === accountOf(user));
  if (!hit) throw new Error(`no entry by ${user}`);
  return hit.rev;
}

async function clearOf(w: World, rev: number): Promise<glogWire.GlogClear> {
  const ans = await w.double.read({
    logId: w.logId!,
    sinceRev: rev,
    readToken: w.double.issue(1)[0],
    wantKept: false,
  });
  const e = ans.entries.find(x => x.rev === rev)!;
  return glogWire.decodeClearBody(glogWire.decodeClearWire(e.clear).body);
}

describe("a set-less departure owes a rekey whenever the departed holds the keys", () => {
  it("a leave appended without the self-ending flag still owes the admins a rekey", async () => {
    const w = await group();
    for (const u of ["own", "adm"] as const) w.devices.get(u)!.reports.length = 0;
    const genBefore = await setGenOf(w);
    flagless = true;
    await w.enqueue("m1", { kind: "leave" });
    await w.quiesce();
    flagless = false;
    const rev = await departureRev(w, "m1");
    expect((await clearOf(w, rev)).endsSelf).toBeFalsy();
    // MUTATION: the duty read from `clear.endsSelf` — the leaver keeps the state key and a live
    //   token until some unrelated rekey.
    for (const u of ["own", "adm"] as const) {
      expect(owedOf(w, u)).toContainEqual(
        expect.objectContaining({ cause: "leave", afterRev: rev }),
      );
    }
    // The rekey lands, and the generation moves past the leaver's wrap.
    w.tick(6 * 60_000);
    await w.quiesce();
    expect(await setGenOf(w)).toBeGreaterThan(genBefore);
    expect(await tail(w, "adm")).toBe(await tail(w, "own"));
  });

  it("a relayed leave of a member the set index does not hold owes nothing", async () => {
    const w = await group();
    // The admins' index of the generation in force no longer lists m1 (a rekey left it out).
    for (const u of ["own", "adm"] as const) {
      const d = w.devices.get(u)!;
      await d.db.runInTransaction(async tx => {
        const held = (await d.store.adminLayer(CONV, tx))!;
        const setIndex = held.layer.setIndex.filter(r => r.accountId !== accountOf("m1"));
        await d.store.putAdminLayer(CONV, held.setGen, { ...held.layer, setIndex }, tx);
      });
      d.reports.length = 0;
    }
    flagless = true;
    await w.enqueue("m1", { kind: "leave" });
    await w.quiesce();
    flagless = false;
    // MUTATION: owed for every departure — a needless rekey for each leave of a member the
    //   set already left out.
    for (const u of ["own", "adm"] as const) expect(owedOf(w, u)).toEqual([]);
  });

  it("an admin device with no readable admin layer owes the rekey", async () => {
    const w = await group();
    // The owner's device holds no layer of the generation in force (it missed it).
    const own = w.devices.get("own")!;
    await own.db.runInTransaction(async tx => {
      const held = (await own.store.adminLayer(CONV, tx))!;
      const setIndex = held.layer.setIndex.filter(r => r.accountId !== accountOf("m1"));
      // A layer of an older generation: it says nothing of the one in force.
      await own.store.putAdminLayer(CONV, held.setGen - 1, { ...held.layer, setIndex }, tx);
    });
    own.reports.length = 0;
    await w.enqueue("m1", { kind: "leave" });
    await w.quiesce();
    const rev = await departureRev(w, "m1");
    // MUTATION: unknown read as "holds no wrap" — a device that missed the layer never rekeys.
    expect(owedOf(w, "own")).toContainEqual(
      expect.objectContaining({ cause: "leave", afterRev: rev }),
    );
  });

  it("a decline without the flag owes it too", async () => {
    const w = await group();
    await w.invite("own", "m2");
    await w.quiesce();
    await w.deliver("m2");
    for (const u of ["own", "adm"] as const) w.devices.get(u)!.reports.length = 0;
    flagless = true;
    await w.enqueue("m2", { kind: "decline" });
    await w.quiesce();
    flagless = false;
    const rev = await departureRev(w, "m2");
    expect((await clearOf(w, rev)).endsSelf).toBeFalsy();
    // MUTATION: the duty read from `clear.endsSelf` — an invitee keeps its invite wrap's keys.
    for (const u of ["own", "adm"] as const) {
      expect(owedOf(w, u)).toContainEqual(
        expect.objectContaining({ cause: "leave", afterRev: rev }),
      );
    }
  });
});
