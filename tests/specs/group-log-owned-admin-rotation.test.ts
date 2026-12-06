/**
 * The update rotates the admin key of every private group this account owns, once: an admin who
 * left, or whose device was revoked, before this build kept the key, and no device can tell
 * which groups that was. The migration keeps each live log's tail as the update found it; the
 * daily pass, on a device whose account is the head's owner, marks the log owed a rotation at
 * that rev and queues one rekey that rotates the key, and clears it whatever the role. Once a
 * rotation lands after that rev nothing is owed on any device (it is derived): it is never
 * repeated, a second owner device marked the same way drops its own rekey as not needed, and
 * one that passes after the rotation landed owes nothing at all.
 *
 * REAL: the group log world (`groupLogWorld.ts`: applier, builder, writer, runtime) and the local
 * migration chain on SQLite.
 */
import { DatabaseSync } from "node:sqlite";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { adminRotationOwed, type LogState } from "@/infrastructure/grouplog/GroupLogStore";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import { CONV, World, type User } from "../helpers/groupLogWorld";

async function join(w: World, user: User): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

/** The owner, an admin and a member. */
async function group(): Promise<World> {
  const w = new World();
  await w.create();
  await join(w, "adm");
  await w.role("own", "adm", "ADMIN");
  await w.quiesce();
  await join(w, "m1");
  return w;
}

async function state(w: World, user: User): Promise<LogState> {
  const d = w.devices.get(user)!;
  return (await d.db.runInTransaction(tx => d.store.load(CONV, tx)))!;
}

/** What the migration lays on every live log: the tail as the update found it. */
async function updateFoundAt(w: World, user: User, rev: number): Promise<void> {
  await w.devices
    .get(user)!
    .db.execute(`UPDATE group_logs SET owner_rotation_from = ? WHERE conversation_id = ?`, [
      rev,
      CONV,
    ]);
}

/** A mark at `rev`, as an owner's daily pass lays it. */
async function markAt(w: World, user: User, rev: number): Promise<void> {
  await w.devices
    .get(user)!
    .db.execute(`UPDATE group_logs SET admin_stale_rev = ? WHERE conversation_id = ?`, [rev, CONV]);
}

interface Queued {
  outbox_id: string;
  idempotency_key: string;
  status: string;
  intent_id: string;
}

const queued = (w: World, user: User) =>
  w.devices.get(user)!.db.getAll<Queued>(
    `SELECT o.outbox_id, o.idempotency_key, o.status, v.intent_id
       FROM outbox o LEFT JOIN group_log_overlay v ON v.outbox_id = o.outbox_id
      WHERE o.op = ? AND o.idempotency_key LIKE 'admin-rotation:%'`,
    [GROUP_LOG_APPEND_OP],
  );

async function setsAbove(w: World, rev: number): Promise<number> {
  const r = await w.devices
    .get("own")!
    .db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM group_log_entries WHERE conversation_id = ? AND has_set = 1 AND rev > ?`,
      [CONV, rev],
    );
  return r!.n;
}

async function settle(w: World): Promise<void> {
  for (let i = 0; i < 3; i++) {
    w.tick(6 * 60_000);
    await w.quiesce();
  }
}

const daily = (w: World, user: User) => w.devices.get(user)!.runtime.daily(CONV);

describe("the one-off admin-key rotation of the groups this account owns", () => {
  it("the update keeps the tail of every live log, and of no other", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_MIGRATIONS_DDL);
    const at = LOCAL_MIGRATIONS.findIndex(m => m.name === "group_log_owned_admin_rotation");
    expect(at).toBeGreaterThan(0);
    for (const m of LOCAL_MIGRATIONS.slice(0, at)) db.exec(m.sql);
    const log = db.prepare(
      `INSERT INTO group_logs (conversation_id, log_id, tail_rev, mode, state)
       VALUES (?, ?, ?, 'prefix', ?)`,
    );
    log.run("live", "a".repeat(64), 7, "live");
    log.run("left", "b".repeat(64), 4, "left");
    log.run("deleted", "c".repeat(64), 2, "deleted");
    db.exec(LOCAL_MIGRATIONS[at].sql);
    const rows = Object.fromEntries(
      (
        db
          .prepare(`SELECT conversation_id, owner_rotation_from, admin_stale_rev FROM group_logs`)
          .all() as Array<{
          conversation_id: string;
          owner_rotation_from: number | null;
          admin_stale_rev: number | null;
        }>
      ).map(r => [r.conversation_id, [r.owner_rotation_from, r.admin_stale_rev]]),
    );
    // MUTATION: every log kept — a group that ended is asked to rotate.
    // Nothing is marked owed by the migration itself: the daily pass asks the head who owns it.
    expect(rows).toEqual({ live: [7, null], left: [null, null], deleted: [null, null] });
  });

  it("an admin's device clears it and queues nothing: only the owner's rotates", async () => {
    const w = await group();
    await updateFoundAt(w, "adm", await w.tailOf("adm"));
    await daily(w, "adm");
    const s = await state(w, "adm");
    // MUTATION: the head's owner not asked — every admin device of every group rekeys on update.
    expect(s.adminStaleRev).toBeNull();
    expect(s.ownerRotationFrom).toBeNull();
    expect(await queued(w, "adm")).toEqual([]);
  });

  it("the owner's daily pass rotates the admin key once, and never asks again", async () => {
    const w = await group();
    const tail = await w.tailOf("own");
    await updateFoundAt(w, "own", tail);
    const before = await state(w, "own");
    // MUTATION: not asked on the daily pass — the mark never lands and nothing rotates.
    await daily(w, "own");
    const marked = await state(w, "own");
    expect(marked.adminStaleRev).toBe(tail);
    expect(marked.ownerRotationFrom).toBeNull();
    expect(adminRotationOwed(marked)).toBe(true);
    expect(await queued(w, "own")).toHaveLength(1);
    const dueAt = async () =>
      (await w.devices
        .get("own")!
        .db.get<{ next_attempt_at: string | null }>(
          `SELECT next_attempt_at FROM outbox WHERE idempotency_key LIKE 'admin-rotation:%'`,
        ))!.next_attempt_at;
    const firstDue = await dueAt();
    // A second pass (another app start) before it lands touches nothing.
    // MUTATION: the queued rekey not looked for — each pass queues it again and pushes its wait
    //   back, so a phone opened often never rotates.
    w.tick(30_000);
    await daily(w, "own");
    expect(await queued(w, "own")).toHaveLength(1);
    expect(await dueAt()).toBe(firstDue);
    await settle(w);
    const after = await state(w, "own");
    expect(adminRotationOwed(after)).toBe(false);
    expect(after.adminChain[after.adminChain.length - 1].rev).toBeGreaterThan(tail);
    expect(Buffer.from(after.adminPub!).equals(Buffer.from(before.adminPub!))).toBe(false);
    expect(await setsAbove(w, tail)).toBe(1);
    // Landed: later passes find nothing owed.
    await daily(w, "own");
    await settle(w);
    expect(await setsAbove(w, tail)).toBe(1);
  });

  it("a group with nothing owed queues nothing", async () => {
    const w = await group();
    // MUTATION: the owed check dropped — every admin device rekeys every group on every pass.
    await daily(w, "own");
    await daily(w, "adm");
    expect(await queued(w, "own")).toEqual([]);
    expect(await queued(w, "adm")).toEqual([]);
  });

  it("the rotation's intent id names nothing a member could land an entry under, and an ended row while still owed is asked again", async () => {
    const w = await group();
    await updateFoundAt(w, "own", await w.tailOf("own"));
    await daily(w, "own");
    const [first] = await queued(w, "own");
    // A writer settles its row on any entry carrying its intent id: a guessable one lets any
    // member land a set-less entry under it and cancel the rotation.
    // MUTATION: the intent id derived from the mark — the rotation can be settled away.
    expect(first.intent_id).not.toContain("admin-rotation");
    expect(first.intent_id).not.toContain(CONV);
    expect(first.intent_id).not.toBe(first.idempotency_key);
    // The row ended without a rotation landing (settled on an entry that did not rotate).
    await w.devices
      .get("own")!
      .db.execute(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`, [first.outbox_id]);
    expect(adminRotationOwed(await state(w, "own"))).toBe(true);
    // MUTATION: an ended row counted as an answer — the rotation is never asked again.
    await daily(w, "own");
    const rows = await queued(w, "own");
    expect(rows).toHaveLength(2);
    expect(rows.filter(r => r.status === "PENDING")).toHaveLength(1);
    expect(new Set(rows.map(r => r.intent_id)).size).toBe(2);
  });

  it("two devices marked at the same rev never both rotate: the second rekey is not needed", async () => {
    const w = await group();
    const tail = await w.tailOf("own");
    await markAt(w, "own", tail);
    await markAt(w, "adm", tail);
    await daily(w, "own");
    await daily(w, "adm");
    expect(await queued(w, "own")).toHaveLength(1);
    expect(await queued(w, "adm")).toHaveLength(1);
    await settle(w);
    // MUTATION: the second rekey not dropped once the first rotated — a second set lands.
    expect(await setsAbove(w, tail)).toBe(1);
    for (const u of ["own", "adm", "m1"] as const) {
      expect(adminRotationOwed(await state(w, u))).toBe(false);
    }
    expect(Buffer.from((await state(w, "adm")).adminPub!)).toEqual(
      Buffer.from((await state(w, "own")).adminPub!),
    );
  });

  it("a second owner device that passes after the first rotation landed owes nothing", async () => {
    const w = await group();
    const foundAt = await w.tailOf("own");
    await updateFoundAt(w, "own", foundAt);
    await daily(w, "own");
    await settle(w);
    expect(await setsAbove(w, foundAt)).toBe(1);
    // The group moves on after the rotation.
    await w.enqueue("own", { kind: "settings", settings: { name: "Later" } });
    await w.quiesce();
    // The account's other device updated at the same moment and runs its pass only now (the
    // same device stands in for it: what it holds is the tail the update found).
    await updateFoundAt(w, "own", foundAt);
    await daily(w, "own");
    // MUTATION: marked at the tail now — each owner device rotates once more.
    expect(adminRotationOwed(await state(w, "own"))).toBe(false);
    await settle(w);
    expect(await setsAbove(w, foundAt)).toBe(1);
  });
});
