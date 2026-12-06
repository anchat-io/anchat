/**
 * Signup's own statements, EXECUTED on a real SQLite with db/schema.server.sql: the signup budget's charge in each of its two
 * buckets, and what prune-pending-users deletes. The Go tests hold that the
 * functions send exactly these (tests/vectors/signup-ops.json,
 * prune-pending-ops.json).
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const vector = (file: string, name: string) =>
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as Array<{
      name: string;
      sql: string;
    }>
  ).find(o => o.name === name)!.sql;
type Op = { kind: string; sql: string; args: unknown[] };
const spend = (name: string): Op =>
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "signup-ops.json"), "utf8")) as Array<{
      name: string;
      op: Op;
    }>
  ).find(o => o.name === name)!.op;
const UNATTESTED = spend("spend_unattested");
const ADMITTED = spend("spend_admitted");
const charge = (op: Op): number => Number(db.prepare(op.sql).run(...(op.args as never[])).changes);
const PRUNE_WALLETS = vector("prune-pending-ops.json", "wallets");
const PRUNE_PROFILES = vector("prune-pending-ops.json", "profiles");
const PRUNE_KEYRINGS = vector("prune-pending-ops.json", "keyrings");
const PRUNE_USERS = vector("prune-pending-ops.json", "users");

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

/** An ISO time `minutes` before now, as the server writes created_at. */
const ago = (minutes: number) =>
  (
    db
      .prepare(`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) AS t`)
      .get(`-${minutes} minutes`) as {
      t: string;
    }
  ).t;

function user(id: string, createdAt: string, active = 0, deletedAt: string | null = null) {
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, `tag-${id}`, active, createdAt, createdAt, deletedAt);
  db.prepare(
    `INSERT INTO profiles (user_id, epoch, version, full_blob, card_blob) VALUES (?, 1, 1, 'f', 'c')`,
  ).run(id);
  db.prepare(
    `INSERT INTO profile_keyrings (user_id, epoch, version, suite, ciphertext) VALUES (?, 1, 1, 1, 'k')`,
  ).run(id);
  db.prepare(
    `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at)
     VALUES (?, ?, 'SOL', ?, 1, ?)`,
  ).run(`w-${id}`, id, `addr-${id}`, createdAt);
}

it("a script that fills the unattested bucket leaves the attested one whole", () => {
  for (let i = 0; i < 100; i++) expect(charge(UNATTESTED)).toBe(1);
  // MUTATION: no hourly figure — the bucket never fills.
  expect(charge(UNATTESTED)).toBe(0);
  // MUTATION: one key for both buckets — the script's hundred lock out every attested signup.
  expect(charge(ADMITTED)).toBe(1);
  const rows = db
    .prepare(`SELECT caller_user_id AS k, COUNT(*) AS n FROM user_lookups GROUP BY k ORDER BY k`)
    .all();
  expect(rows).toEqual([
    { k: "signup:admitted", n: 1 },
    { k: "signup:unattested", n: 100 },
  ]);
});

it("prunes an abandoned signup after a day, and never a vanished account or a finished one", () => {
  user("abandoned", ago(60 * 25));
  user("fresh", ago(60));
  user("finished", ago(60 * 25), 1);
  user("vanished", ago(60 * 25), 0, ago(60 * 24));
  db.prepare(PRUNE_WALLETS).run();
  db.prepare(PRUNE_PROFILES).run();
  db.prepare(PRUNE_KEYRINGS).run();
  db.prepare(PRUNE_USERS).run();
  const left = (
    db.prepare(`SELECT user_id FROM users ORDER BY user_id`).all() as Array<{
      user_id: string;
    }>
  ).map(r => r.user_id);
  // MUTATION: deleted_at not excluded — a vanished account's tombstone goes,
  // and its public id can be signed up again by anyone.
  expect(left).toEqual(["finished", "fresh", "vanished"]);
  const wallets = (
    db.prepare(`SELECT user_id FROM wallets ORDER BY user_id`).all() as Array<{
      user_id: string;
    }>
  ).map(r => r.user_id);
  expect(wallets).toEqual(["finished", "fresh", "vanished"]);
  // The profile ciphertexts go with their abandoned account, in the same
  // cascade, and stay with every account that stays.
  const profiles = (
    db.prepare(`SELECT user_id FROM profiles ORDER BY user_id`).all() as Array<{
      user_id: string;
    }>
  ).map(r => r.user_id);
  // MUTATION: the profiles statement dropped — an orphan ciphertext row outlives its account.
  expect(profiles).toEqual(["finished", "fresh", "vanished"]);
  // The own-device keyring is a child of the account in the same cascade.
  const keyrings = (
    db.prepare(`SELECT user_id FROM profile_keyrings ORDER BY user_id`).all() as Array<{
      user_id: string;
    }>
  ).map(r => r.user_id);
  // MUTATION: the keyrings statement dropped — an orphan ciphertext of contacts' keys outlives its account.
  expect(keyrings).toEqual(["finished", "fresh", "vanished"]);
});
