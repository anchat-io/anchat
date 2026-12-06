/**
 * Online status and last seen are one value for the whole account: under Ghost Trail no
 * contact sees them, an excepted one included. When the device first acts for the account
 * after an update, with Ghost Trail on and nothing toggled, every handed door is flagged
 * hidden once — an excepted contact's, which an earlier build left shown, and every other;
 * a pass already run queues nothing.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import {
  presenceFlagsReconciledKey,
  reconcilePresenceFlagsOnce,
} from "@/infrastructure/delivery/presenceFlagsReconcile";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const store = (AsyncStorage as unknown as { __store: Map<string, string> }).__store;

beforeEach(() => {
  store.clear();
});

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

/**
 * Bob, under Ghost Trail, with Alice as a contact he exempted (an earlier build showed her)
 * and Carol as a plain one. `doorIds`: every door Bob handed, sorted.
 */
async function bobUnderGhostTrail(): Promise<{ B: Party; doorIds: string[] }> {
  const A = makeParty("alice");
  const B = makeParty("bob");
  const C = makeParty("carol");
  for (const p of [A, B, C]) await goLive(p);
  await befriend(A, B);
  await befriend(C, B);
  B.ghostTrail.on = true;
  const doorIds = await B.db.runInTransaction(async tx => {
    const a = (await readContact(tx as never, A.userId))!;
    await B.records.put(
      "contact",
      A.userId,
      { ...a, exempt: { ...a.exempt, ghost_trail: true } },
      tx,
    );
    const c = (await readContact(tx as never, C.userId))!;
    return [...a.doors_to_peer, ...c.doors_to_peer].map(d => d.door_id).sort();
  });
  return { B, doorIds };
}

/** The door ids the presence flags queued since `from`, shown and hidden. */
const flagged = (p: Party, from: number) => {
  const ops = p.queued
    .slice(from)
    .filter(q => q.op === "door.presence-flags")
    .map(q => q.payload as { show: string[]; hide: string[] });
  return {
    show: ops.flatMap(o => o.show).sort(),
    hide: ops.flatMap(o => o.hide).sort(),
  };
};

describe("the presence flags after an update", () => {
  it("the first start hides every handed door, the exempted contact's included; the next queues nothing", async () => {
    const { B, doorIds } = await bobUnderGhostTrail();
    expect(doorIds.length).toBeGreaterThan(1);
    let before = B.queued.length;
    expect(await reconcilePresenceFlagsOnce({ userId: B.userId, doors: B.doors })).toEqual({
      kind: "reconciled",
      hidden: doorIds.length,
    });
    // MUTATION: the pass not run at start — the exempted contact keeps seeing us online.
    expect(flagged(B, before)).toEqual({ show: [], hide: doorIds });
    expect(await AsyncStorage.getItem(presenceFlagsReconciledKey(B.userId))).not.toBeNull();

    before = B.queued.length;
    // MUTATION: the mark not read — every start spends the door-flag budget on no-ops.
    expect(await reconcilePresenceFlagsOnce({ userId: B.userId, doors: B.doors })).toEqual({
      kind: "already-done",
    });
    expect(flagged(B, before)).toEqual({ show: [], hide: [] });
  });

  it("a pass killed before its mark runs again and hides the same doors, never shows one", async () => {
    const { B, doorIds } = await bobUnderGhostTrail();
    await reconcilePresenceFlagsOnce({ userId: B.userId, doors: B.doors });
    store.clear();
    const before = B.queued.length;
    await reconcilePresenceFlagsOnce({ userId: B.userId, doors: B.doors });
    expect(flagged(B, before)).toEqual({ show: [], hide: doorIds });
  });

  it("Ghost Trail off: nothing queued, and the pass is done", async () => {
    const { B } = await bobUnderGhostTrail();
    B.ghostTrail.on = false;
    const before = B.queued.length;
    expect(await reconcilePresenceFlagsOnce({ userId: B.userId, doors: B.doors })).toEqual({
      kind: "reconciled",
      hidden: 0,
    });
    // MUTATION: the pass run whatever Ghost Trail says — a show queued for every door.
    expect(flagged(B, before)).toEqual({ show: [], hide: [] });
    expect(await AsyncStorage.getItem(presenceFlagsReconciledKey(B.userId))).not.toBeNull();
  });
});
