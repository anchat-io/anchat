/**
 * A sender the head lists is judged only on a head that is not known to miss a departure
 * (`behindOnDepartures`): while this device holds a receipt for an entry it has not applied, or
 * waits to be wrapped again and an entry it could not read shows a departure in its clear half.
 * Never otherwise: a member left out of a rekey reads its group on its old head for as long as
 * it waits, and a log that is frozen or not followed is never "behind" (it would park every
 * message of the group for good).
 *
 * REAL: the group log world (`groupLogWorld.ts`), each device's store, and the membership port
 * the composition root wires (`makeGroupMembershipSource`). The opener's use of the answer is
 * held by `group-seal-once.test.ts` ("a listed sender waits ...").
 */
import { makeGroupMembershipSource } from "@/infrastructure/delivery/groupChainRead";
import { GROUP_LOG_FROZEN } from "@/infrastructure/grouplog/GroupLogApplier";
import * as deliveryPorts from "@/infrastructure/delivery/deliveryPorts";
import { CONV, World, accountOf, type User } from "../helpers/groupLogWorld";
import { DEPOSIT_SIGNING, openGroupDeposit } from "../helpers/groupDepositOpen";

const HOUR = 3_600_000;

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
  await join(w, "adm");
  await w.role("own", "adm", "ADMIN");
  await w.quiesce();
  await join(w, "m1");
  await join(w, "m2");
  return w;
}

const port = (w: World, user: User) =>
  makeGroupMembershipSource({ store: w.devices.get(user)!.store });

async function behind(w: World, user: User): Promise<boolean> {
  const d = w.devices.get(user)!;
  return d.db.runInTransaction(tx => port(w, user).behindOnDepartures(CONV, tx));
}

async function knownBehind(w: World, user: User): Promise<boolean> {
  const d = w.devices.get(user)!;
  return d.db.runInTransaction(tx => port(w, user).knownBehind(CONV, tx));
}

/** The receipt of the entry at `rev`, as a deposit hands it to a device that did not read it. */
async function handReceipt(w: World, user: User, rev: number): Promise<void> {
  const ans = await w.double.read({
    logId: w.logId!,
    sinceRev: rev,
    readToken: w.double.issue(1)[0],
    wantKept: false,
  });
  const e = ans.entries.find(x => x.rev === rev)!;
  const { entryHash } = await import("@/data/crypto/v2/glogWire");
  const d = w.devices.get(user)!;
  const hash = entryHash(w.logId!, e.rev, e.prevHash, {
    clear: e.clear,
    sealed: e.sealed,
    removalSealed: e.removalSealed,
  });
  expect(
    await d.db.runInTransaction(tx => d.applier.noteReceipt(CONV, rev, hash, e.receipt, tx)),
  ).toBe("held");
}

/** An admin's change landed on the server; `user` has not read it yet. */
async function landUnread(w: World, actor: User, intent: Parameters<World["enqueue"]>[1]) {
  await w.enqueue(actor, intent);
  await w.pump(actor);
  return w.tailOf(actor);
}

describe("a listed sender waits only while the head may miss a departure", () => {
  it("a listed sender waits while this device holds a receipt for an entry it has not applied, and is judged once it has: read if still a member, refused if that entry removed it", async () => {
    const w = await group();
    const removal = await landUnread(w, "own", {
      kind: "remove",
      userIds: [accountOf("m2")],
      ban: false,
    });
    await handReceipt(w, "m1", removal);
    const m1 = w.devices.get("m1")!;
    const listed = async (u: User) =>
      m1.db.runInTransaction(async tx =>
        (await port(w, "m1").head(CONV, tx))!.members.some(
          m => m.userId === accountOf(u) && m.accepted,
        ),
      );
    // The head still lists m2: without the wait its message would be read.
    expect(await listed("m2")).toBe(true);
    // MUTATION: asked for unlisted senders only — a member removed by an entry this device holds
    //   the receipt of is read as a member.
    expect(await behind(w, "m1")).toBe(true);
    await w.read("m1");
    expect(await behind(w, "m1")).toBe(false);
    // Judged on the head that holds the removal: m2 is out (refused past the in-flight window),
    // the owner is still a member (read).
    expect(await listed("m2")).toBe(false);
    expect(await listed("own")).toBe(true);
    const removedAt = await m1.db.runInTransaction(tx =>
      port(w, "m1").removedAtMs(CONV, accountOf("m2"), tx),
    );
    expect(removedAt).not.toBeNull();
  });

  it("a member left out of a rekey keeps reading while no unread entry shows a departure", async () => {
    const w = await group();
    await leaveOut(w, "m1");
    // Left out: its head is known to be behind, and it waits for a rejoin.
    expect(await knownBehind(w, "m1")).toBe(true);
    // MUTATION: `knownBehind` used for a listed sender — the left-out member reads nothing of
    //   its group until an admin comes online, and loses messages past the retention.
    expect(await behind(w, "m1")).toBe(false);
  });

  it("the same member waits once an unread entry carries a removal copy, and reads again after it anchors", async () => {
    const w = await group();
    const kept = await leaveOut(w, "m1");
    await landUnread(w, "own", { kind: "remove", userIds: [accountOf("m2")], ban: false });
    await w.read("m1");
    // MUTATION: the mark not set — m2's later messages are read on a head that misses its removal.
    expect(await behind(w, "m1")).toBe(true);
    // Wrapped again (its secret back, the next rekey wraps it): it anchors on a head that holds
    // the departure, and the wait ends.
    await restoreSecrets(w, "m1", kept);
    await landUnread(w, "own", {
      kind: "rekey",
      cause: "periodic",
      afterRev: await w.tailOf("own"),
    });
    await w.read("m1");
    const s = await w.devices
      .get("m1")!
      .db.runInTransaction(tx => w.devices.get("m1")!.store.load(CONV, tx));
    expect(s!.mode).not.toBe("awaiting");
    expect(await behind(w, "m1")).toBe(false);
    // Left out once more, with nothing unread that says anyone left: it reads again.
    // MUTATION: the mark not cleared on anchoring — the departure it already holds holds every
    //   listed sender the next time it is left out.
    await leaveOut(w, "m1");
    expect(await behind(w, "m1")).toBe(false);
  });

  it("a log that is not live, or frozen, is never behind", async () => {
    const w = await group();
    const m1 = w.devices.get("m1")!;
    const removal = await landUnread(w, "own", {
      kind: "remove",
      userIds: [accountOf("m2")],
      ban: false,
    });
    await handReceipt(w, "m1", removal);
    expect(await behind(w, "m1")).toBe(true);
    // A read the server withholds ends in a freeze (`GROUP_LOG_WITHHELD`): the log never moves
    // again, so the receipt above its tail must not hold the group's messages for ever.
    // The server serves a tail below the held receipt, twice a minute apart.
    const served = removal - 1;
    await m1.db.runInTransaction(tx => m1.applier.noteServedTail(CONV, served, tx));
    w.tick(61_000);
    m1.db.emitted.length = 0;
    await m1.db.runInTransaction(tx => m1.applier.noteServedTail(CONV, served, tx));
    expect((await m1.db.runInTransaction(tx => m1.store.load(CONV, tx)))!.status).toBe(
      "GROUP_LOG_WITHHELD",
    );
    // MUTATION: the freeze unread — every message of a frozen group waits until it expires.
    expect(await behind(w, "m1")).toBe(false);
    // And it is said, so what waited is asked again at once, not at its expiry.
    // MUTATION: not emitted — the parked deposits wait out the retention.
    expect(m1.db.emitted.map(e => e.topic)).toContain(GROUP_LOG_FROZEN);
    await m1.db.execute(
      `UPDATE group_logs SET status = NULL, state = 'left' WHERE conversation_id = ?`,
      [CONV],
    );
    expect(await behind(w, "m1")).toBe(false);
  });
});

/** `user`'s device loses its member secret, and the next rekey cannot wrap it: left out. */
async function leaveOut(
  w: World,
  user: User,
): Promise<Array<{ kind: string; key_counter: number; secret: string }>> {
  const d = w.devices.get(user)!;
  const kept = await d.db.getAll<{ kind: string; key_counter: number; secret: string }>(
    `SELECT kind, key_counter, secret FROM group_log_member_secrets WHERE conversation_id = ?`,
    [CONV],
  );
  await d.db.execute(`DELETE FROM group_log_member_secrets WHERE conversation_id = ?`, [CONV]);
  await landUnread(w, "own", { kind: "rekey", cause: "periodic", afterRev: await w.tailOf("own") });
  await w.read(user);
  const s = await d.db.runInTransaction(tx => d.store.load(CONV, tx));
  expect(s!.mode).toBe("awaiting");
  expect(s!.status).toBe("GROUP_REKEY_MISSED");
  return kept;
}

async function restoreSecrets(
  w: World,
  user: User,
  kept: Array<{ kind: string; key_counter: number; secret: string }>,
): Promise<void> {
  const d = w.devices.get(user)!;
  for (const k of kept) {
    await d.db.execute(
      `INSERT OR REPLACE INTO group_log_member_secrets (conversation_id, kind, key_counter, secret)
       VALUES (?, ?, ?, ?)`,
      [CONV, k.kind, k.key_counter, k.secret],
    );
  }
}

/** A deposit from `sender` to `user`'s device, sealed at `sealedAtMs`, as the real opener opens it. */
const openFrom = (w: World, user: User, sender: User, sealedAtMs: number) =>
  openGroupDeposit({ d: w.devices.get(user)!, self: user, sender, sealedAtMs, nowMs: w.clock });

describe("a member removed while this device was left out", () => {
  beforeEach(() => {
    jest
      .spyOn(deliveryPorts, "heldStandingOf")
      .mockImplementation(() => ({ standing: true, ed25519Pub: DEPOSIT_SIGNING.publicKey }));
  });
  afterEach(() => jest.restoreAllMocks());

  it("is dated when this device first knew someone left: what it sent while the device waited is refused after the device anchors", async () => {
    const w = await group();
    const kept = await leaveOut(w, "m1");
    await landUnread(w, "own", { kind: "remove", userIds: [accountOf("m2")], ban: false });
    await w.read("m1");
    const knewAt = w.clock;
    // An hour on, still waiting: m2's message waits, unread.
    w.tick(HOUR);
    const heldAt = w.clock;
    expect((await openFrom(w, "m1", "m2", heldAt)).kind).toBe("wait");
    // Another hour, then wrapped again: the anchored head no longer lists m2.
    w.tick(HOUR);
    await restoreSecrets(w, "m1", kept);
    await landUnread(w, "own", {
      kind: "rekey",
      cause: "periodic",
      afterRev: await w.tailOf("own"),
    });
    await w.read("m1");
    const m1 = w.devices.get("m1")!;
    const removedAt = await m1.db.runInTransaction(tx =>
      port(w, "m1").removedAtMs(CONV, accountOf("m2"), tx),
    );
    // MUTATION: dated at the re-wrap — the removed member's message held for an hour is read.
    expect(removedAt).toBe(knewAt);
    expect(await openFrom(w, "m1", "m2", heldAt)).toEqual({
      kind: "refused",
      reason: "GROUP_SENDER_REMOVED",
    });
    // A message in flight when the device learned of it is still read.
    expect((await openFrom(w, "m1", "m2", knewAt)).kind).toBe("groupEvent");
  });
});
