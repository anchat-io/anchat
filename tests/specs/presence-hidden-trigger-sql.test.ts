/**
 * NO PRESENCE IS STORED UNDER GHOST TRAIL, EXECUTED on db/schema.server.sql.
 *
 * - `presence-set`'s statement (tests/vectors/presence-set-ops.json, written by
 *   its function_test.go) stores OFFLINE and no time at all while the caller's
 *   Ghost Trail is on, whatever the device sent; as sent otherwise.
 * - The trigger `presence_cleared_when_hidden` (migration 0349) clears what was
 *   stored the moment the flag turns on, whichever function wrote the flag, and
 *   touches nothing on any other change of it.
 * - 0350 clears it once for the accounts already under Ghost Trail.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const SET_STATUS = (
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "presence-set-ops.json"), "utf8")) as {
    sql: string;
  }[]
)[0].sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  for (const id of ["ghost", "open"]) {
    db.prepare(
      `INSERT INTO users (user_id, status, last_seen, status_updated_at, created_at, updated_at)
       VALUES (?, 'ONLINE', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z', 't', 't')`,
    ).run(id);
    db.prepare(`INSERT INTO user_settings (user_id) VALUES (?)`).run(id);
  }
});
afterEach(() => db.close());

const presence = (id: string) =>
  db
    .prepare(`SELECT status, last_seen, status_updated_at FROM users WHERE user_id = ?`)
    .get(id) as { status: string; last_seen: string | null; status_updated_at: string | null };
const setGhost = (id: string, on: 0 | 1) =>
  db.prepare(`UPDATE user_settings SET ghost_trail_enabled = ? WHERE user_id = ?`).run(on, id);
const send = (id: string, status: string) => db.prepare(SET_STATUS).run(status, id);

describe("presence.set", () => {
  for (const status of ["ONLINE", "OFFLINE"]) {
    test(`under Ghost Trail, ${status} stores OFFLINE with no time`, () => {
      setGhost("ghost", 1);
      send("ghost", status);
      // MUTATION: the CASE dropped from last_seen — a per-minute stamp at rest.
      expect(presence("ghost")).toEqual({
        status: "OFFLINE",
        last_seen: null,
        status_updated_at: null,
      });
    });
  }

  test("without it, the status as sent at the minute", () => {
    send("open", "ONLINE");
    const p = presence("open");
    expect(p.status).toBe("ONLINE");
    expect(p.last_seen).toMatch(/:00\.000Z$/);
    expect(p.status_updated_at).toBe(p.last_seen);
  });
});

describe("Ghost Trail turned on clears what was stored", () => {
  test("0 to 1 clears the status and the last seen of that account alone", () => {
    setGhost("ghost", 1);
    expect(presence("ghost")).toEqual({
      status: "OFFLINE",
      last_seen: null,
      status_updated_at: null,
    });
    expect(presence("open").status).toBe("ONLINE");
  });

  test("1 to 1 and 1 to 0 touch nothing", () => {
    setGhost("ghost", 1);
    // A status that a later write left (as an older server could have).
    db.exec(`UPDATE users SET status = 'ONLINE', last_seen = 'x' WHERE user_id = 'ghost'`);
    setGhost("ghost", 1);
    // MUTATION: the WHEN reduced to NEW = 1 — every rewrite of the flag clears.
    expect(presence("ghost")).toMatchObject({ status: "ONLINE", last_seen: "x" });
    setGhost("ghost", 0);
    expect(presence("ghost")).toMatchObject({ status: "ONLINE", last_seen: "x" });
  });

  test("another column of the settings row touches nothing", () => {
    db.exec(`UPDATE user_settings SET theme = 'DARK' WHERE user_id = 'ghost'`);
    expect(presence("ghost").status).toBe("ONLINE");
  });
});

test("0350 clears the accounts already under Ghost Trail, once", () => {
  // The flag set as it stood before the trigger existed.
  db.exec(`DROP TRIGGER presence_cleared_when_hidden`);
  setGhost("ghost", 1);
  expect(presence("ghost").status).toBe("ONLINE");

  db.exec(
    readFileSync(
      join(ROOT, "db", "migrations", "0350_presence_cleared_when_hidden_backfill.sql"),
      "utf8",
    ),
  );

  expect(presence("ghost")).toEqual({
    status: "OFFLINE",
    last_seen: null,
    status_updated_at: null,
  });
  expect(presence("open").status).toBe("ONLINE");
});
