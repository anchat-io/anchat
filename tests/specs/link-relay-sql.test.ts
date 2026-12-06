/**
 * A device link's relay, its statements EXECUTED.
 *
 * The exact statements link-relay and prune-link-rendezvous send — written to
 * tests/vectors/link-relay-ops.json and prune-link-rendezvous-ops.json by their Go
 * tests, which fail when the code stops producing them — run against a real SQLite
 * with db/schema.server.sql (migration 0277 included), in the order and with the
 * values the function binds:
 *
 *  - the first writer of a slot wins; the same bytes again are a retry; other bytes
 *    are refused (`slot_taken`);
 *  - slot i needs slot i−1;
 *  - a put of slot 4 erases slots 1-3, a put of slot 5 slots 1-4, and the hash of an
 *    erased slot still tells a retry from a second writer;
 *  - each accepted put moves the expiry; an expired rendezvous takes nothing;
 *  - a get is counted, at most 600;
 *  - a token opens one rendezvous;
 *  - the prune takes expired slots, and a rendezvous row only past its token's month;
 *  - nothing the relay stores names an account, a device or an address.
 *
 * The bearer secret's comparison is the function's (constant time, in Go: one
 * answer for an unknown rendezvous and a wrong secret, function_test.go); the auth
 * read here is the one statement it reads the stored hash with.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const sqlOf = (fn: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${fn}-ops.json`), "utf8")) as {
        name: string;
        sql: string;
      }[]
    ).map(v => [v.name, v.sql]),
  );
const RELAY = sqlOf("link-relay");
const PRUNE = sqlOf("prune-link-rendezvous");

const LIFE = 5 * 60 * 1000;
const BUDGET = 600;
const NOW = 1_795_000_000_000;
const RV = "a1".repeat(16);
const AUTH_HASH = "ab".repeat(32);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const hashOf = (blob: string) =>
  createHash("sha256").update(Buffer.from(blob, "base64")).digest("hex");
const blobOf = (fill: number) => Buffer.alloc(4096, fill).toString("base64");

/** An open, as the function binds it; true when it inserted. */
function open(rv = RV, token = "t".repeat(64), epoch = 202611, now = NOW): boolean {
  return (
    Number(db.prepare(RELAY["open"]).run(rv, AUTH_HASH, token, epoch, now + LIFE).changes) === 1
  );
}

type PutState = { expires_at_ms: number; held: string | null; prev: number };

/**
 * A put, as the function sends it in one transaction, and its answer as the
 * function names it from the commit's own read.
 */
function put(slot: number, blob: string, now = NOW, rv = RV): string {
  const h = hashOf(blob);
  db.exec("BEGIN");
  db.prepare(RELAY["put"]).run(rv, slot, blob, h, rv, now, slot, rv, slot);
  db.prepare(RELAY["erase"]).run(rv, slot, slot, rv, slot, h);
  db.prepare(RELAY["extend"]).run(now + LIFE, rv, now, rv, slot, h);
  const state = db.prepare(RELAY["put state"]).all(slot, slot, rv) as PutState[];
  db.exec("COMMIT");
  if (state.length !== 1) return "rendezvous_unknown";
  const s = state[0];
  if (s.held === h) return "ok";
  if (s.expires_at_ms <= now) return "rendezvous_expired";
  if (s.held) return "slot_taken";
  if (slot > 1 && s.prev !== 1) return "slot_out_of_order";
  return "storage_error";
}

/** A get, as the function sends it; the slots, or the refusal's reason. */
function get(afterSlot: number, now = NOW): string | Array<{ slot: number; blob: string }> {
  db.exec("BEGIN");
  const counted = Number(db.prepare(RELAY["count get"]).run(RV, now, BUDGET).changes);
  const slots = db.prepare(RELAY["slots"]).all(RV, afterSlot) as Array<{
    slot: number;
    blob: string;
  }>;
  const state = db.prepare(RELAY["get state"]).all(RV) as Array<{ expires_at_ms: number }>;
  db.exec("COMMIT");
  if (state.length !== 1) return "rendezvous_unknown";
  if (counted !== 1) return state[0].expires_at_ms <= now ? "rendezvous_expired" : "link_get_budget";
  return slots.map(s => ({ slot: s.slot, blob: s.blob }));
}

const expiry = () =>
  (
    db.prepare("SELECT expires_at_ms FROM link_rendezvous WHERE rv_id = ?").get(RV) as {
      expires_at_ms: number;
    }
  ).expires_at_ms;

describe("a slot is written once, in order", () => {
  it("the first writer wins; the same bytes are a retry; other bytes are refused", () => {
    open();
    expect(put(1, blobOf(1))).toBe("ok");
    expect(put(1, blobOf(1))).toBe("ok");
    // MUTATION: an upsert on the slot — a second writer replaces the HELLO A reads.
    expect(put(1, blobOf(2))).toBe("slot_taken");
    expect(get(0)).toEqual([{ slot: 1, blob: blobOf(1) }]);
  });

  it("slot i needs slot i−1", () => {
    open();
    // MUTATION: the order term dropped — a CHALLENGE before any HELLO.
    expect(put(2, blobOf(2))).toBe("slot_out_of_order");
    expect(put(1, blobOf(1))).toBe("ok");
    expect(put(3, blobOf(3))).toBe("slot_out_of_order");
    expect(put(2, blobOf(2))).toBe("ok");
    expect(put(3, blobOf(3))).toBe("ok");
  });

  it("a get answers the slots above the one asked, in order", () => {
    open();
    put(1, blobOf(1));
    put(2, blobOf(2));
    expect(get(1)).toEqual([{ slot: 2, blob: blobOf(2) }]);
    expect(get(2)).toEqual([]);
  });
});

describe("the grant and the DONE erase what came before", () => {
  it("slot 4 erases 1-3, slot 5 erases 1-4, and a retry of an erased slot is told from a writer", () => {
    open();
    for (const s of [1, 2, 3, 4]) expect(put(s, blobOf(s))).toBe("ok");
    // MUTATION: no erasure — the HELLO's keys and the reveal stay at rest with the grant.
    expect(get(0)).toEqual([{ slot: 4, blob: blobOf(4) }]);
    expect(put(3, blobOf(3))).toBe("ok");
    expect(put(3, blobOf(9))).toBe("slot_taken");
    expect(put(5, blobOf(5))).toBe("ok");
    // The grant's ciphertext goes with the DONE.
    expect(get(0)).toEqual([{ slot: 5, blob: blobOf(5) }]);
    expect(
      db.prepare("SELECT slot, blob = '' AS erased FROM link_slots ORDER BY slot").all(),
    ).toEqual([1, 2, 3, 4, 5].map(slot => ({ slot, erased: slot < 5 ? 1 : 0 })));
  });

  it("a slot 4 that did not land erases nothing", () => {
    open();
    for (const s of [1, 2, 3]) put(s, blobOf(s));
    db.prepare(RELAY["put"]).run(RV, 4, blobOf(4), hashOf(blobOf(4)), RV, NOW, 4, RV, 4);
    // A second writer's slot 4 refused: its erase finds its bytes nowhere.
    expect(put(4, blobOf(7))).toBe("slot_taken");
    db.prepare("DELETE FROM link_slots WHERE slot = 4").run();
    expect((get(0) as unknown[]).length).toBe(3);
  });
});

describe("the rendezvous lives five minutes without the next slot", () => {
  it("each accepted put moves the expiry; a refused one does not", () => {
    open();
    expect(expiry()).toBe(NOW + LIFE);
    put(1, blobOf(1), NOW + 60_000);
    // MUTATION: a fixed expiry — a link whose owner types slowly dies mid-flight.
    expect(expiry()).toBe(NOW + 60_000 + LIFE);
    put(1, blobOf(2), NOW + 120_000);
    expect(expiry()).toBe(NOW + 60_000 + LIFE);
    // Never earlier: a put judged on a clock behind cannot shorten it.
    put(2, blobOf(2), NOW + 30_000);
    expect(expiry()).toBe(NOW + 60_000 + LIFE);
  });

  it("an expired rendezvous takes nothing and answers nothing", () => {
    open();
    put(1, blobOf(1));
    const late = NOW + LIFE + 1;
    expect(put(2, blobOf(2), late)).toBe("rendezvous_expired");
    expect(get(0, late)).toBe("rendezvous_expired");
    // A retry of a slot it already holds is still its own.
    expect(put(1, blobOf(1), late)).toBe("ok");
    expect(expiry()).toBe(NOW + LIFE);
  });

  it("an unknown rendezvous is one answer", () => {
    expect(put(1, blobOf(1))).toBe("rendezvous_unknown");
    expect(get(0)).toBe("rendezvous_unknown");
    expect(db.prepare(RELAY["auth"]).all(RV)).toEqual([]);
    open();
    expect(db.prepare(RELAY["auth"]).all(RV)).toEqual([{ auth_hash: AUTH_HASH }]);
  });
});

describe("gets are counted", () => {
  it("answers 600 gets, then refuses by name", () => {
    open();
    put(1, blobOf(1));
    for (let i = 0; i < BUDGET; i++) expect(Array.isArray(get(0))).toBe(true);
    // MUTATION: the budget term dropped — a holder of the QR polls for ever.
    expect(get(0)).toBe("link_get_budget");
  });
});

describe("a link token opens one rendezvous", () => {
  it("a spent token and a taken id insert nothing, and the collision says which", () => {
    expect(open()).toBe(true);
    // MUTATION: the token's UNIQUE dropped — one token opens rendezvous after rendezvous.
    expect(open("b2".repeat(16))).toBe(false);
    expect(open(RV, "u".repeat(64))).toBe(false);
    expect(db.prepare(RELAY["open state"]).all("b2".repeat(16), "t".repeat(64))).toEqual([
      { rv_id: RV, auth_hash: AUTH_HASH, token_hash: "t".repeat(64), expires_at_ms: NOW + LIFE },
    ]);
  });
});

describe("the prune", () => {
  const pruneSlots = (now: number) => Number(db.prepare(PRUNE["slots"]).run(now, 500).changes);
  const pruneRv = (now: number, oldest: number) =>
    Number(db.prepare(PRUNE["rendezvous"]).run(now, oldest, 500).changes);

  it("takes an expired rendezvous's slots, and its row only once its month is past", () => {
    open(RV, "t".repeat(64), 202610);
    put(1, blobOf(1));
    open("b2".repeat(16), "u".repeat(64), 202611, NOW + 10 * LIFE);
    put(1, blobOf(1), NOW, "b2".repeat(16));
    expect(pruneSlots(NOW)).toBe(0);
    const later = NOW + LIFE + 1;
    // MUTATION: the expiry term dropped — a live link loses its slots.
    expect(pruneSlots(later)).toBe(1);
    // Its month (202610) still redeemable while 202610 is the oldest taken.
    expect(pruneRv(later, 202610)).toBe(0);
    expect(pruneRv(later, 202611)).toBe(1);
    expect(db.prepare("SELECT rv_id FROM link_rendezvous").all()).toEqual([
      { rv_id: "b2".repeat(16) },
    ]);
  });
});

describe("the relay names nobody", () => {
  it("its tables hold no account, device or address column", () => {
    for (const table of ["link_rendezvous", "link_slots"]) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        c => c.name,
      );
      for (const c of cols) expect({ table, c, named: /user|device|account|addr|ip/.test(c) }).toEqual({
        table,
        c,
        named: false,
      });
    }
  });
});
