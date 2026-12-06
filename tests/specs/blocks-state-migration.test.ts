/**
 * Migrations 0184 (server) and 0185 (local): a block is the state of a pair, not a list of instances.
 *
 * Since the baseline squash the conversion they ran on existing instances
 * has nothing to convert (a fresh namespace or device holds
 * none), so what is held here is the schema as it ends: ONE row per pair, no
 * id, no tombstone. (The server's user and call blocks left later, with the
 * delivery plane: delivery-plane-no-pair.test.ts.)
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

function schema(target: "server" | "local"): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "db", `schema.${target}.sql`), "utf8"));
  return db;
}

const table = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
const columns = (db: DatabaseSync, t: string) =>
  table(db, `PRAGMA table_info(${t})`).map(r => r.name);

describe("the server's blocks, as the schema ends (0184)", () => {
  it("holds no tombstone, no id, and the pair's index", () => {
    const db = schema("server");
    const names = table(db, `SELECT name FROM sqlite_master WHERE name LIKE '%block%'`).map(
      r => r.name,
    );
    expect(names).not.toContain("block_tombstones");
    expect(names).toEqual(expect.arrayContaining(["group_blocks", "idx_group_blocks_conversation"]));
    // MUTATION: the id kept — an instance again.
    expect(columns(db, "group_blocks")).toEqual([
      "user_id",
      "conversation_id",
      "blocked_at",
      "server_seq",
      "name",
    ]);
    expect(columns(db, "state_decisions")).toEqual([
      "topic",
      "kind",
      "entity",
      "field",
      "user_id",
      "device",
      "server_seq",
    ]);
    db.close();
  });

  it("is one row per pair", () => {
    const db = schema("server");
    const block = `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq, name)
                     VALUES ('V', 'conv-1', 't', 4, 'Hikers')`;
    db.exec(block);
    // MUTATION: a second instance of the pair accepted.
    expect(() => db.exec(block)).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});

describe("the device's blocks, as the schema ends (0185)", () => {
  it("holds no tombstone and no id, one row per pair of each kind", () => {
    const db = schema("local");
    expect(table(db, `SELECT name FROM sqlite_master WHERE name = 'block_tombstones'`)).toEqual([]);
    expect(columns(db, "user_blocks")).toEqual([
      "blocker_user_id",
      "blocked_user_id",
      "blocked_at",
      "server_seq",
    ]);
    expect(columns(db, "group_blocks")).toEqual([
      "user_id",
      "conversation_id",
      "blocked_at",
      "server_seq",
      "name",
    ]);
    expect(columns(db, "call_blocks")).toEqual(["blocker_user_id", "blocked_user_id", "blocked_at"]);
    for (const insert of [
      `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at, server_seq) VALUES ('me', 'bob', 't', 5)`,
      `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq, name) VALUES ('me', 'g1', 't', 4, 'H')`,
      `INSERT INTO call_blocks (blocker_user_id, blocked_user_id, blocked_at) VALUES ('me', 'bob', 't')`,
    ]) {
      db.exec(insert);
      // MUTATION: a second instance of the pair accepted.
      expect(() => db.exec(insert)).toThrow(/UNIQUE|PRIMARY/);
    }
    db.close();
  });
});
