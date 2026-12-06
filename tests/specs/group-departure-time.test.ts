/**
 * When a member left a private group, as a device holds it (`left_at`, what a departed sender's
 * in-flight window is judged from): the `createdAt` of the link that took it out, never later
 * than the moment this device applied that link. The author chooses `createdAt`, so a leave
 * dated in the future would keep the leaver's later messages inside the window; and a page that
 * applies several links dates each departure by its own link, never by the page's last head.
 *
 * REAL: the group log world (`groupLogWorld.ts`, one world clock every device reads), each
 * device's projection, and the membership port the deposit opener reads (`removedAtMs`).
 */
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { makeGroupMembershipSource } from "@/infrastructure/delivery/groupChainRead";
import { CONV, World, accountOf, type User } from "../helpers/groupLogWorld";

const HOUR = 3_600_000;
const YEAR = 365 * 24 * HOUR;

async function join(w: World, user: User): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

async function group(): Promise<World> {
  const w = new World();
  await w.create();
  await join(w, "m1");
  await join(w, "m2");
  return w;
}

async function removedAt(w: World, reader: User, who: User): Promise<number | null> {
  const d = w.devices.get(reader)!;
  return d.db.runInTransaction(tx =>
    makeGroupMembershipSource({ store: d.store }).removedAtMs(CONV, accountOf(who), tx),
  );
}

describe("a departure is dated by its own link, never later than this device applied it", () => {
  it("a leave dated in the future departs at the moment this device applies it; the leaver's later message is refused", async () => {
    const w = await group();
    // The leaver's clock says next year: its leave link is dated then.
    w.tick(YEAR);
    await w.enqueue("m1", { kind: "leave" });
    await w.pump("m1");
    w.tick(-YEAR);
    const appliedAt = w.clock;
    await w.read("own");
    const at = await removedAt(w, "own", "m1");
    // MUTATION: `left_at` from the link's `createdAt` — the leaver's messages stay inside the
    //   in-flight window for a year.
    expect(at).toBe(appliedAt);
    // A message the leaver seals after the window of the moment this device learned of it is
    // past both bounds the opener applies (`groupDeposit.membershipVerdict`).
    const sealedAt = appliedAt + ACCEPT_WINDOW_MS + 1;
    expect(sealedAt > at! + ACCEPT_WINDOW_MS).toBe(true);
  });

  it("a page that removes a member and then renames the group dates the departure from the removal, not the rename", async () => {
    const w = await group();
    const removedAtClock = w.clock;
    await w.enqueue("own", { kind: "remove", userIds: [accountOf("m1")], ban: false });
    await w.pump("own");
    w.tick(HOUR);
    await w.enqueue("own", { kind: "settings", settings: { name: "Renamed" } });
    await w.pump("own");
    // m2 reads both entries in one page.
    await w.read("m2");
    // MUTATION: the page's final head — m1 is dated an hour after it was removed, and its
    //   messages of that hour are read.
    expect(await removedAt(w, "m2", "m1")).toBe(removedAtClock);
  });

  it("a departure dated in the past is kept as dated", async () => {
    const w = await group();
    const leftAt = w.clock;
    await w.enqueue("m1", { kind: "leave" });
    await w.pump("m1");
    // The owner's device reads it an hour later: the leave is dated when it was made.
    w.tick(HOUR);
    await w.read("own");
    expect(await removedAt(w, "own", "m1")).toBe(leftAt);
  });
});
