/**
 * The commit of a tier announcement, EXECUTED.
 *
 * serverless/oramahost/tierchanged_test.go writes the statements a non-client
 * writer (the expiry cron, nft-reconcile) puts in its own
 * transaction to tests/vectors/tier-changed-ops.json; they run here on a real
 * SQLite with db/schema.server.sql. What is held: one event per receiver feed and
 * per subject, appended in order, carrying the subject and no tier; the owed rows
 * left as the wakes; and the predicate that says a subscription row has stopped
 * granting equals the negation of the active-row predicate every tier read uses.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Entry {
  name: string;
  ops?: { kind: "exec" | "query"; sql: string; args?: unknown[] }[];
  sql?: string;
}
const VECTORS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "tier-changed-ops.json"), "utf8"),
) as Entry[];
const ANNOUNCE = VECTORS.find(v => v.name.startsWith("announce"))!.ops!;
const ENDED = VECTORS.find(v => v.name === "a row that has ended")!.sql!;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function member(conv: string, type: "GROUP" | "DIRECT", user: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES (?, ?, 'ann', 't', 't')`,
  ).run(conv, type);
  db.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
     VALUES (?, ?, ?, 'ACCEPTED', 't')`,
  ).run(`${conv}:${user}`, conv, user);
}

describe("the announcement's commit", () => {
  it("appends one event per receiver and subject, naming the subject and no tier", () => {
    for (const u of ["ann", "bob", "cy"]) member("g", "GROUP", u);
    for (const u of ["ann", "dee"]) member("dm", "DIRECT", u);
    db.exec("BEGIN");
    for (const op of ANNOUNCE) db.prepare(op.sql).run(...((op.args ?? []) as never[]));
    db.exec("COMMIT");

    const events = (topic: string) =>
      (
        db
          .prepare(`SELECT seq, type, data FROM events WHERE topic = ? ORDER BY seq`)
          .all(topic) as {
          seq: number;
          type: string;
          data: string;
        }[]
      ).map(e => ({ seq: e.seq, type: e.type, data: JSON.parse(e.data) as unknown }));

    // ann and bob share the group, so each is told of both; cy likewise; dee only
    // knows ann (a DM) and is told of her alone. Ordered by part (the subject).
    const both = [
      { seq: 1, type: "user.tier_changed", data: { user_id: "ann" } },
      { seq: 2, type: "user.tier_changed", data: { user_id: "bob" } },
    ];
    // MUTATION: a tier in the payload, a missing self copy, or UNION ALL's duplicate.
    expect(events("user/ann/feed")).toEqual(both);
    expect(events("user/bob/feed")).toEqual(both);
    expect(events("user/cy/feed")).toEqual(both);
    expect(events("user/dee/feed")).toEqual([
      { seq: 1, type: "user.tier_changed", data: { user_id: "ann" } },
    ]);
    // Nobody else's feed gets anything.
    expect(
      (db.prepare(`SELECT COUNT(DISTINCT topic) AS n FROM events`).get() as { n: number }).n,
    ).toBe(4);

    // The owed rows are left as the topics' wakes; no event copy is left unappended.
    const owed = db
      .prepare(
        `SELECT kind, COUNT(*) AS n FROM fanout_owed WHERE change_key = 'tier.changed:k' GROUP BY kind`,
      )
      .all() as { kind: string; n: number }[];
    expect(owed).toEqual([{ kind: "wake", n: 7 }]);
  });

  it("announces nothing for a subject nobody is related to but itself", () => {
    db.exec("BEGIN");
    for (const op of ANNOUNCE) db.prepare(op.sql).run(...((op.args ?? []) as never[]));
    db.exec("COMMIT");
    // The subject's own devices still hear of it.
    const topics = (
      db.prepare(`SELECT topic FROM events ORDER BY topic`).all() as { topic: string }[]
    ).map(r => r.topic);
    expect(topics).toEqual(["user/ann/feed", "user/bob/feed"]);
  });
});

describe("a row has ended exactly where it no longer grants", () => {
  // Every tier read asks one predicate of a line
  // (oh.SubscriptionGrantsSQL: access_until not passed); "ended" must be its
  // exact negation for a line with an end, for every source.
  const GRANTS = VECTORS.find(v => v.name === "a row that grants")!.sql!;

  it("is the negation of the granting predicate, for every source and moment", () => {
    const insert = db.prepare(
      `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, expires_at,
         access_until, auto_renew, store_id, created_at, updated_at)
       VALUES (?, 'u', 'VIP', ?, 't', ?, ?, ?, ?, 't', 't')`,
    );
    const moments: (string | null)[] = [null];
    for (const delta of ["+1 day", "+1 minute", "-1 minute", "-1 day", "-6 days", "-8 days"]) {
      moments.push((db.prepare(`SELECT datetime('now', ?) AS d`).get(delta) as { d: string }).d);
    }
    let n = 0;
    for (const source of ["CRYPTO", "APPLE", "GOOGLE", "ADMIN", "TRIAL", "GIFT"]) {
      const store = source === "APPLE" || source === "GOOGLE";
      for (const at of moments) {
        insert.run(`s${n}`, source, at, at, store ? 1 : null, store ? `store-${n}` : null);
        n++;
      }
    }
    const ended = db.prepare(`SELECT subscription_id FROM subscriptions s WHERE ${ENDED}`).all();
    const granting = db.prepare(`SELECT subscription_id FROM subscriptions WHERE ${GRANTS}`).all();
    // MUTATION: an "ended" that reads expires_at announces a paid row in its
    // grace; one that misses a source never announces it.
    expect(ended.length + granting.length).toBe(n);
    const ids = (rows: unknown[]) =>
      rows.map(r => (r as { subscription_id: string }).subscription_id);
    expect(ids(ended).filter(e => ids(granting).includes(e))).toEqual([]);
    // A line whose access_until is ahead grants even when its expiry passed
    // (a CRYPTO line in its renewal grace, an Apple line in billing grace).
    db.prepare(
      `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, expires_at,
         access_until, created_at, updated_at)
       VALUES ('grace', 'u', 'VIP', 'CRYPTO', 't', datetime('now','-1 day'), datetime('now','+6 days'), 't', 't')`,
    ).run();
    expect(
      db
        .prepare(`SELECT 1 FROM subscriptions s WHERE ${ENDED} AND subscription_id = 'grace'`)
        .all(),
    ).toEqual([]);
    expect(ended.length).toBeGreaterThan(5);
  });
});
