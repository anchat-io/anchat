/**
 * The role-less public group chains, gone on both sides (migrations 0356, 0357).
 *
 * No build that judges roles reads a role-less link. A device emptying its chain
 * table before the deletion of those groups reaches it leaves them with no chain,
 * on which nothing is signed; the server drops what a deleted group left behind,
 * and only that. The gate the operator runs before the minimum build is raised
 * is executed here too.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const LOCAL = "0357_role_less_chain_links_dropped";
const SERVER_FILE = join(ROOT, "db", "migrations", "0356_deleted_groups_chain_rows.sql");

describe("on a device", () => {
  it("every chain link held before the upgrade is gone after it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_MIGRATIONS_DDL);
    const at = LOCAL_MIGRATIONS.findIndex(
      m => `${String(m.version).padStart(4, "0")}_${m.name}` === LOCAL,
    );
    expect(at).toBeGreaterThan(0);
    for (const m of LOCAL_MIGRATIONS.slice(0, at)) db.exec(m.sql);
    db.exec(`INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
             VALUES ('g1', 0, '{"members":[{"user_id":"a"}]}', 'a', 's', 't'),
                    ('g2', 0, '{"members":[{"user_id":"b"}]}', 'b', 's', 't')`);

    db.exec(LOCAL_MIGRATIONS[at].sql);

    // MUTATION: the migration left out of the chain — the parser refuses every held link
    // on every read until the group's deletion arrives.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM group_state_links`).get()).toEqual({ n: 0 });
    db.close();
  });
});

describe("on the server", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(serverSchemaSql());
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, deleted_at)
             VALUES ('dead', 'GROUP', 'o', 't', 't', 'gone'), ('dead-room', 'CHANNEL', 'o', 't', 't', 'gone'),
                    ('live', 'GROUP', 'o', 't', 't', NULL);`);
    for (const c of ["dead", "dead-room", "live"]) {
      db.prepare(
        `INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
         VALUES (?, 0, ?, 'o', 's', 't')`,
      ).run(
        c,
        c === "live"
          ? '{"members":[{"user_id":"o","role":"OWNER"}]}'
          : '{"members":[{"user_id":"o"}]}',
      );
      db.prepare(
        `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed) VALUES (?, 'k2', 'k1', 'o', 'x')`,
      ).run(c);
      db.prepare(
        `INSERT INTO group_card_keys (conversation_id, user_id, archive_key_id, profile_epoch, sealed)
                  VALUES (?, 'o', 'k', 1, 'x')`,
      ).run(c);
    }
  });
  afterEach(() => db.close());

  const left = (table: string) =>
    (
      db.prepare(`SELECT DISTINCT conversation_id FROM ${table} ORDER BY 1`).all() as {
        conversation_id: string;
      }[]
    ).map(r => r.conversation_id);
  const gate = () => {
    const sql = /--\s+(SELECT[\s\S]*?AS stale;)/
      .exec(readFileSync(SERVER_FILE, "utf8"))![1]
      .replace(/\n--\s*/g, " ");
    return (db.prepare(sql).get() as Record<string, number>).stale;
  };

  it("drops a deleted group's rows, and its rooms', and keeps a live group's", () => {
    db.exec(readFileSync(SERVER_FILE, "utf8"));

    // MUTATION: a live group's rows dropped too — its chain gone, nobody can sign on it again.
    for (const table of ["group_state_links", "archive_key_links", "group_card_keys"]) {
      expect(left(table)).toEqual(["live"]);
    }
  });

  it("the gate counts a live role-less chain, and nothing once only role-bearing chains stand", () => {
    db.exec(readFileSync(SERVER_FILE, "utf8"));
    expect(gate()).toBe(0);
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('old', 'GROUP', 'o', 't', 't');
             INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
             VALUES ('old', 0, '{"members":[{"user_id":"o"}]}', 'o', 's', 't');`);
    // MUTATION: the gate's role test inverted — a live role-less group passes it.
    expect(gate()).toBe(1);
  });

  it("the gate counts a live group with no chain at all", () => {
    db.exec(readFileSync(SERVER_FILE, "utf8"));
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('bare', 'GROUP', 'o', 't', 't'), ('bare-room', 'CHANNEL', 'o', 't', 't');`);
    // MUTATION: the chain-less term left out — a group nobody can sign on passes the gate.
    // A room keeps its group's chain and is never counted.
    expect(gate()).toBe(1);
  });
});
