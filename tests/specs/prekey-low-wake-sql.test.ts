/**
 * The wake a fetch owes a device whose one-time prekey pool it left low, and the
 * note that keeps it ONE — EXECUTED (migration 0161).
 *
 * The statements are the server's own, written to
 * tests/vectors/prekey-low-wake-ops.json by serverless/oramahost/prekeywake_test.go,
 * run here against db/schema.server.sql. What is asserted is what a device is
 * owed: no wake while the pool is at or above its mark, exactly one when a fetch
 * leaves it below, none more however many contacts fetch next, one again after
 * the device filled the pool and it fell anew.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { POOL_LOW_WATER } from "@/data/crypto/v2/prekeyGeneration";
import { serverSchemaSql } from "../helpers/serverSchema";

type Op = { kind: "exec" | "query"; sql: string; args?: unknown[] };
const ROOT = join(__dirname, "..", "..");
const VECTORS = new Map(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "prekey-low-wake-ops.json"), "utf8"),
    ) as Array<{
      name: string;
      ops: Op[];
    }>
  ).map(v => [v.name, v.ops]),
);
const opsOf = (name: string): Op[] => {
  const ops = VECTORS.get(name);
  if (!ops) throw new Error(`no vector ${name}`);
  return ops;
};

const USER = "u1";
const DEVICE = "d1";
const T0 = "2026-10-31T10:00:00.000Z";

let db: DatabaseSync;
let nextKey = 0;

function run(op: Op): number {
  return Number(db.prepare(op.sql).run(...((op.args ?? []) as never[])).changes);
}

/** `n` unused keys in a pool of a device. */
function keys(pool: "msg" | "call", n: number, user = USER, device = DEVICE): string[] {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `opk-${nextKey++}`;
    db.prepare(
      `INSERT INTO user_one_time_prekeys
         (user_id, device_id, opk_id, x25519_opk_pub, mlkem_opk_pub, pool, used, created_at)
       VALUES (?, ?, ?, 'x', 'm', ?, 0, ?)`,
    ).run(user, device, id, pool, T0);
    ids.push(id);
  }
  return ids;
}

const unused = (pool: "msg" | "call", user = USER, device = DEVICE): number =>
  (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM user_one_time_prekeys
          WHERE user_id = ? AND device_id = ? AND pool = ? AND used = 0`,
      )
      .get(user, device, pool) as { n: number }
  ).n;

/** What prekeys-fetch commits for a claim: the UPDATE, then the wake statements. Returns what the wake wrote. */
function fetch(pool: "msg" | "call"): number {
  const id = (
    db
      .prepare(
        `SELECT opk_id FROM user_one_time_prekeys WHERE user_id = ? AND device_id = ? AND pool = ? AND used = 0 LIMIT 1`,
      )
      .get(USER, DEVICE, pool) as { opk_id: string } | undefined
  )?.opk_id;
  db.exec("BEGIN");
  if (id) {
    db.prepare(
      `UPDATE user_one_time_prekeys SET used = 1
        WHERE user_id = ? AND device_id = ? AND opk_id = ? AND used = 0`,
    ).run(USER, DEVICE, id);
  }
  let wrote = 0;
  for (const op of opsOf(pool === "msg" ? "wake msg" : "wake call")) wrote += run(op);
  db.exec("COMMIT");
  return wrote;
}

const owed = () =>
  db
    .prepare(`SELECT topic, kind, event_type, data FROM fanout_owed ORDER BY topic`)
    .all() as Array<{
    topic: string;
    kind: string;
    event_type: string;
    data: string;
  }>;
const noted = () =>
  db.prepare(`SELECT user_id, device_id, woken_at FROM prekey_low_wake`).all() as Array<{
    user_id: string;
    device_id: string;
    woken_at: number;
  }>;
const clear = () => run(opsOf("clear")[0]);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  nextKey = 0;
});
afterEach(() => db.close());

describe("the wake a fetch owes", () => {
  it("is not owed while the pool the fetch leaves is AT its mark", () => {
    keys("msg", POOL_LOW_WATER.msg + 1);
    // The fetch leaves exactly the mark: the device refills only BELOW it.
    // MUTATION: `<=` — a wake the device cannot act on, with the note standing.
    expect(fetch("msg")).toBe(0);
    expect(unused("msg")).toBe(POOL_LOW_WATER.msg);
    expect(owed()).toEqual([]);
    expect(noted()).toEqual([]);
  });

  it("is owed, once, by the fetch that leaves the pool one below its mark", () => {
    keys("msg", POOL_LOW_WATER.msg);
    expect(fetch("msg")).toBe(3); // the live frame, the push trigger, the note
    expect(unused("msg")).toBe(POOL_LOW_WATER.msg - 1);

    const rows = owed();
    expect(rows.map(r => r.topic)).toEqual(["prekeys:low", `user/${USER}/account`]);
    expect(rows.every(r => r.kind === "publish" && r.event_type === "prekeys.low")).toBe(true);
    const live = JSON.parse(rows.find(r => r.topic === `user/${USER}/account`)!.data);
    expect(live).toEqual({
      kind: "event",
      topic: `user/${USER}/account`,
      data: { type: "prekeys.low", device_id: DEVICE },
    });
    const trigger = JSON.parse(rows.find(r => r.topic === "prekeys:low")!.data);
    expect(trigger.data.ids).toEqual({ user_id: USER, device_id: DEVICE });
    expect(noted()).toHaveLength(1);
  });

  it("is not owed again to the contacts who fetch next, whether or not the first was sent", () => {
    keys("msg", POOL_LOW_WATER.msg);
    fetch("msg");
    // MUTATION: no note in the condition — a wake per fetch, a storm at the phone.
    for (let i = 0; i < 10; i++) expect(fetch("msg")).toBe(0);
    expect(owed()).toHaveLength(2);

    // The wake was sent (its rows claimed and deleted): the note, not the rows,
    // is what keeps the next fetches quiet.
    db.exec("DELETE FROM fanout_owed");
    for (let i = 0; i < 5; i++) expect(fetch("msg")).toBe(0);
    expect(owed()).toEqual([]);
    expect(noted()).toHaveLength(1);
  });

  it("is owed again by the first fall after the device filled its pools", () => {
    keys("msg", POOL_LOW_WATER.msg);
    keys("call", 30);
    fetch("msg");
    db.exec("DELETE FROM fanout_owed");
    expect(noted()).toHaveLength(1);

    keys("msg", 100); // the device's look, then the publish that carries it
    expect(clear()).toBe(1);
    expect(noted()).toEqual([]);

    // Fall again, below the mark.
    for (let i = unused("msg"); i > POOL_LOW_WATER.msg; i--) fetch("msg");
    expect(owed()).toEqual([]);
    expect(fetch("msg")).toBe(3);
    expect(owed()).toHaveLength(2);
  });

  it("does not fail when an earlier wake of the device is still unsent", () => {
    keys("msg", POOL_LOW_WATER.msg);
    keys("call", 30);
    fetch("msg");
    // The device filled up (the note went) before the sweep sent the first wake,
    // and fell again. The new wake meets the old rows on their key.
    keys("msg", 100);
    expect(clear()).toBe(1);
    for (let i = unused("msg"); i > POOL_LOW_WATER.msg; i--) fetch("msg");
    // MUTATION: ON CONFLICT removed — the claim's own commit fails on the key.
    expect(() => fetch("msg")).not.toThrow();
    expect(owed()).toHaveLength(2);
  });

  it("is owed for an empty pool as well as for a pool a claim emptied", () => {
    expect(unused("msg")).toBe(0);
    expect(fetch("msg")).toBe(3);
    expect(noted()).toHaveLength(1);
  });

  it("judges each pool against its own mark, and by the pool the fetch took from", () => {
    keys("call", POOL_LOW_WATER.call + 1);
    expect(fetch("call")).toBe(0); // 10: at the call mark, not below
    expect(fetch("call")).toBe(3); // 9
    // MUTATION: the msg mark for the call pool — woken at 11..19, which the
    // device (refilling a call pool below 10) would ignore.
  });

  it("counts only this device's own keys", () => {
    keys("msg", 3, USER, "other-device");
    keys("msg", POOL_LOW_WATER.msg + 5, USER, "another");
    keys("msg", POOL_LOW_WATER.msg);
    expect(fetch("msg")).toBe(3);
  });

  it("is noted for the device it is about and no other", () => {
    keys("msg", POOL_LOW_WATER.msg);
    fetch("msg");
    expect(noted()).toEqual([expect.objectContaining({ user_id: USER, device_id: DEVICE })]);
  });
});

describe("the note, until the pools are filled", () => {
  const credential = (user: string, device: string) =>
    db
      .prepare(
        `INSERT INTO device_credentials
           (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at)
         VALUES (?, ?, 'e', 'x', 'm', 's', ?, '2099-01-01T00:00:00.000Z')`,
      )
      .run(user, device, T0);

  const woken = () => {
    keys("msg", POOL_LOW_WATER.msg);
    fetch("msg");
    expect(noted()).toHaveLength(1);
  };

  it("stays while a pool is still below its mark", () => {
    woken();
    keys("msg", POOL_LOW_WATER.msg - unused("msg") - 1); // 19: one short
    keys("call", 30);
    expect(clear()).toBe(0);
    expect(noted()).toHaveLength(1);
  });

  it("goes at exactly the marks of both pools — the state the device leaves them in", () => {
    woken();
    keys("msg", POOL_LOW_WATER.msg - unused("msg"));
    keys("call", POOL_LOW_WATER.call);
    // MUTATION: `>` — a pool filled exactly to its mark keeps the note, and
    // that device is never woken again.
    expect(clear()).toBe(1);
    expect(noted()).toEqual([]);
  });

  it("stays while only one of the two pools is filled", () => {
    woken();
    keys("msg", 100);
    // MUTATION: msg only — the call pool, still empty, is then never woken for.
    expect(unused("call")).toBe(0);
    expect(clear()).toBe(0);
    expect(noted()).toHaveLength(1);
  });

  it("does not count keys already spent as filling a pool", () => {
    woken();
    keys("call", 30);
    const spent = keys("msg", 50);
    for (const id of spent)
      db.prepare(`UPDATE user_one_time_prekeys SET used = 1 WHERE opk_id = ?`).run(id);
    expect(clear()).toBe(0);
  });

  it("goes with the device's credential", () => {
    credential(USER, DEVICE);
    credential(USER, "keeper");
    woken();
    db.prepare(
      `INSERT INTO prekey_low_wake (user_id, device_id, woken_at) VALUES (?, 'keeper', 1)`,
    ).run(USER);
    db.prepare(`DELETE FROM device_credentials WHERE user_id = ? AND device_id = ?`).run(
      USER,
      DEVICE,
    );
    // MUTATION: no trigger — a removed device's row outlives it.
    expect(noted().map(n => n.device_id)).toEqual(["keeper"]);
  });

  it("is read by the cheap look before a write that would change nothing", () => {
    const [read] = opsOf("marked");
    const marked = () => db.prepare(read.sql).all(...((read.args ?? []) as never[])).length;
    expect(marked()).toBe(0);
    woken();
    expect(marked()).toBe(1);
  });
});

describe("a wake owed under a change already tried takes its count", () => {
  // The device's wake is a change of its own (one key a device, a row per
  // topic). The sweep counts, backs off and gives up per change, so a row added
  // to a key the sweep has already tried starts where the change stands: one
  // count, one wait, one give-up time. This is the fifth writer of owed rows;
  // the four behind a client write are client-write-sql's.
  const KEY = `prekeys-low:${USER}:${DEVICE}`;
  const waitsUntil = () => Date.now() + 3600000;

  it("starts at the change's count and wait when the other topic's row is still owed", () => {
    keys("msg", POOL_LOW_WATER.msg);
    const until = waitsUntil();
    // The trigger topic's row is still owed and has been tried five times;
    // the account topic's is not there (it was sent).
    db.prepare(
      `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, attempts, next_attempt_at)
       VALUES (?, '', 'prekeys:low', 'publish', 'prekeys.low', '{}', '{}', ?, 5, ?)`,
    ).run(KEY, Date.now() - 3600000, until);

    fetch("msg");

    // MUTATION: the writer without the carry — the new row counts from 0.
    const added = db
      .prepare(
        `SELECT topic, attempts, next_attempt_at FROM fanout_owed WHERE change_key = ? AND topic = ?`,
      )
      .all(KEY, `user/${USER}/account`);
    expect(added).toEqual([{ topic: `user/${USER}/account`, attempts: 5, next_attempt_at: until }]);
  });

  it("starts at no attempts, due at once, when the change has no rows", () => {
    keys("msg", POOL_LOW_WATER.msg);

    fetch("msg");

    expect(
      db.prepare(`SELECT attempts, next_attempt_at FROM fanout_owed ORDER BY topic`).all(),
    ).toEqual([
      { attempts: 0, next_attempt_at: 0 },
      { attempts: 0, next_attempt_at: 0 },
    ]);
  });
});
