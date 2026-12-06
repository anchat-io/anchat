/**
 * The wake a new want owes each holder account, and the note that keeps it ONE — EXECUTED
 * (option A; migration 0333).
 *
 * The statements are the server's own, written to tests/vectors/archive-want-wake-ops.json by
 * serverless/oramahost/archivewantwake_test.go, run here against db/schema.server.sql. What is
 * asserted is what a holder is owed: one wake for a want this call added under the charge it
 * recorded; none for a re-ask, a receipt alone, or a call over the budget; none more within
 * `ArchiveWantRewakeMs`; one again after it for any ask of a want still standing (a lost wake, a
 * look that answered nothing); and the asker's own account only when another of its devices
 * would hear it.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { serverSchemaSql } from "../helpers/serverSchema";

type Op = { kind: "exec" | "query"; sql: string; args?: unknown[] };
const ROOT = join(__dirname, "..", "..");
const VECTORS = new Map(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "archive-want-wake-ops.json"), "utf8"),
    ) as Array<{ name: string; ops: Op[] }>
  ).map(v => [v.name, v.ops]),
);
const opsOf = (name: string): Op[] => {
  const ops = VECTORS.get(name);
  if (!ops) throw new Error(`no vector ${name}`);
  return ops;
};

// The vectors' call: conversation g-1, device pixel of `asker`, at 1000 ms.
const NOW = 1000;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const run = (op: Op): number =>
  Number(db.prepare(op.sql).run(...((op.args ?? []) as never[])).changes);

/** A want of the vectors' device in the vectors' conversation, at `at`. */
function want(keyId: string, at: number): void {
  db.prepare(
    `INSERT INTO archive_key_wants (conversation_id, key_id, requester_device_id, requester_user_id, created_at)
     VALUES ('g-1', ?, 'pixel', 'asker', ?)`,
  ).run(keyId, at);
}

/** A device of `user` that stands (its credential unexpired) and named a push topic. */
function standingDevice(user: string, device: string): void {
  db.prepare(
    `INSERT INTO device_credentials (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub,
       account_sig, created_at, expires_at)
     VALUES (?, ?, 'e', 'x', 'm', 's', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')`,
  ).run(user, device);
  db.prepare(
    `INSERT INTO mailboxes (mailbox_id, user_id, device_id, push_topic_id, created_min, push_provider, push_tag)
     VALUES (?, ?, ?, 'topic', 0, 'apns', '0123456789abcdef')`,
  ).run(`mb-${user}-${device}`, user, device);
}

/** One call's commit after its want rows: the charge, then the wakes. Returns the owed holders. */
function commit(
  charge: "charge news" | "charge receipt" | null,
  wakesVector: "wakes" | "wakes later" = "wakes",
): string[] {
  if (charge) for (const op of opsOf(charge)) run(op);
  const wakes = opsOf(wakesVector);
  const owed: string[] = [];
  for (let i = 0; i < wakes.length; i += 2) {
    if (run(wakes[i]) > 0) owed.push(String(wakes[i + 1].args![0]));
    run(wakes[i + 1]);
  }
  return owed;
}

const owedRows = () =>
  db.prepare(`SELECT change_key, topic, kind FROM fanout_owed ORDER BY change_key`).all() as Array<{
    change_key: string;
    topic: string;
    kind: string;
  }>;

describe("a new want owes each holder one silent wake", () => {
  it("a want added now, charged now: the author is woken, and the asker's account when a sibling would hear it", () => {
    standingDevice("asker", "tablet");
    want("k-1", NOW);
    expect(commit("charge news")).toEqual(["asker", "author"]);
    expect(owedRows()).toEqual([
      { change_key: "archive-want-wake:asker", topic: "archive:wanted", kind: "publish" },
      { change_key: "archive-want-wake:author", topic: "archive:wanted", kind: "publish" },
    ]);
  });

  it("the asker's own account with no other standing device is not woken: nobody would hear it", () => {
    // MUTATION: the sibling condition dropped — a recovering phone with no sibling wakes itself.
    standingDevice("asker", "pixel"); // the asking device alone
    want("k-1", NOW);
    expect(commit("charge news")).toEqual(["author"]);
  });

  it("a re-ask adds no want: no charge, no wake", () => {
    // MUTATION: the news condition dropped from the charge — a re-ask spends the budget and wakes.
    want("k-1", NOW - 500);
    expect(commit("charge news")).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM user_lookups`).get()).toEqual({ n: 0 });
  });

  it("a receipt alone is charged (its frames go) but wakes nobody: no want was added", () => {
    want("k-1", NOW - 500);
    expect(commit("charge receipt")).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM user_lookups`).get()).toEqual({ n: 1 });
  });

  it("over the budget: the want stands, nobody is woken", () => {
    const hour = opsOf("charge news")[1].args!;
    const limit = Number(hour[4]);
    for (let i = 0; i < limit; i++) {
      db.prepare(`INSERT INTO user_lookups (caller_user_id, looked_up_at) VALUES (?, ?)`).run(
        String(hour[0]),
        NOW - 1 - i,
      );
    }
    want("k-1", NOW);
    expect(commit("charge news")).toEqual([]);
  });

  it("once per holder within the rewake window, whatever the asker files", () => {
    want("k-1", NOW);
    expect(commit("charge news")).toEqual(["author"]);
    db.exec(`DELETE FROM user_lookups`);
    want("k-2", NOW);
    // MUTATION: the note's condition dropped — every new want wakes every holder again.
    expect(commit("charge news")).toEqual([]);
  });

  it("a look that answered nothing re-wakes later: a re-ask of the standing want past the window", () => {
    // The holder was woken and looked (nothing clears the note at a look), and the want still
    // stands: the push was lost, or the pass died. The asker's next ask past the window — not
    // news, not charged — wakes it again, and moves the note on.
    want("k-1", NOW);
    expect(commit("charge news")).toEqual(["author"]);
    db.exec(`DELETE FROM fanout_owed`); // sent
    // MUTATION: the stale branch dropped — the want waits for a holder's app to come to the front.
    expect(commit(null, "wakes later")).toEqual(["author"]);
    const later = Number(opsOf("wakes later")[1].args![1]);
    expect(
      db.prepare(`SELECT woken_at FROM archive_want_wake WHERE user_id = 'author'`).get(),
    ).toEqual({
      woken_at: later,
    });
    // An answered want is gone (archivekey-distribute deletes it): nothing standing, no wake.
    db.exec(`DELETE FROM archive_key_wants`);
    db.exec(`UPDATE archive_want_wake SET woken_at = 0`);
    expect(commit(null, "wakes later")).toEqual([]);
  });

  it("an account whose last credential goes takes its note with it", () => {
    want("k-1", NOW);
    commit("charge news");
    standingDevice("author", "d");
    db.exec(`DELETE FROM device_credentials WHERE user_id = 'author'`);
    expect(db.prepare(`SELECT user_id FROM archive_want_wake`).all()).toEqual([]);
  });
});
