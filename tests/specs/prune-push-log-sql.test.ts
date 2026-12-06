/**
 * `prune-push-log`, EXECUTED: the push ledgers go once
 * nothing reads them, a batch at a time. Runs the exact statements the function
 * sends (tests/vectors/prune-push-log-ops.json, written by
 * serverless/prune-push-log/function_test.go) against db/schema.server.sql,
 * each bound to (cutoff, batch size) as the run binds them.
 *
 * What it must hold: each statement removes at most a batch, and only rows
 * older than its cutoff; a reminder claim goes only once its subscription can
 * no longer be selected by subscription-expiry-reminders (gone, no expiry, or
 * more than 3 days past it), never while the reminder cron could still read it.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "prune-push-log-ops.json"), "utf8"),
) as Array<{ name: string; sql: string }>;
const sqlOf = (name: string) => OPS.find(o => o.name === name)!.sql;

const DAY = 86_400_000;
const NOW = Date.now();

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const run = (name: string, cutoff: number, limit = 500) =>
  Number(db.prepare(sqlOf(name)).run(cutoff, limit).changes);
const count = (table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

it("every ledger: only rows past the cutoff, at most a batch of them", () => {
  for (const [name, table, cols] of [
    ["push_log", "push_log", "message_id, user_id, sent_at"],
    ["request_push_log", "request_push_log", "request_key, user_id, sent_at"],
    ["push_quiet", "push_quiet", "user_id, conversation_id, last_sound_at"],
  ] as const) {
    for (let i = 0; i < 5; i++)
      db.prepare(`INSERT INTO ${table} (${cols}) VALUES (?, 'u', ?)`).run(
        `old${i}`,
        NOW - 10 * DAY,
      );
    db.prepare(`INSERT INTO ${table} (${cols}) VALUES ('new', 'u', ?)`).run(NOW);

    // MUTATION: the LIMIT dropped — the whole backlog in one statement.
    expect(run(name, NOW - 7 * DAY, 2)).toBe(2);
    expect(run(name, NOW - 7 * DAY, 500)).toBe(3);
    // MUTATION: the cutoff dropped or inverted — a row inside its window goes.
    expect(count(table)).toBe(1);
  }
});

describe("subscription_reminder_log", () => {
  const iso = (offsetDays: number) => new Date(NOW + offsetDays * DAY).toISOString();
  function sub(id: string, expiresAt: string | null) {
    db.prepare(
      `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, expires_at, created_at, updated_at)
       VALUES (?, 'u', 'PREMIUM', 'CRYPTO', 't', ?, 't', 't')`,
    ).run(id, expiresAt);
  }
  function claim(id: string, sentDaysAgo: number) {
    db.prepare(
      `INSERT INTO subscription_reminder_log (subscription_id, slot, sent_at) VALUES (?, 'expired', ?)`,
    ).run(id, NOW - sentDaysAgo * DAY);
  }
  const left = () =>
    (
      db
        .prepare(`SELECT subscription_id FROM subscription_reminder_log ORDER BY 1`)
        .all() as Array<{
        subscription_id: string;
      }>
    ).map(r => r.subscription_id);

  it("goes once its subscription can no longer be reminded, and not before", () => {
    sub("long-past", iso(-40));
    claim("long-past", 40);
    claim("gone", 40); // the subscription row is gone
    sub("lifetime", null);
    claim("lifetime", 40);
    sub("just-past", iso(-1)); // still selected by the reminder cron (> -2 days)
    claim("just-past", 40);
    sub("upcoming", iso(5)); // a long-lived claim on a row still in its window
    claim("upcoming", 40);
    sub("recent", iso(-40));
    claim("recent", 3); // younger than 30 days

    run("subscription_reminder_log", NOW - 30 * DAY);

    // MUTATION: the subscription condition dropped — a claim the cron still
    // reads goes, and the reminder fires twice. The age condition dropped — a
    // claim three days old goes.
    expect(left()).toEqual(["just-past", "recent", "upcoming"]);
  });
});
