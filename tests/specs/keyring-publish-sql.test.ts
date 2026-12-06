/**
 * keyring.publish's commit, EXECUTED.
 *
 * The exact statements serverless/keyring-publish commits — written to
 * tests/vectors/keyring-publish-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule:
 *
 *  - the keyring is a compare-and-set on its OWN version: a writer that read an
 *    older one is refused `keyring_version` in the commit's guard, with the numbers
 *    it needs, and writes neither a keyring nor an event;
 *  - it is sealed for the profile's CURRENT epoch: a keyring sealed under a root the
 *    profile has left is refused `keyring_epoch`;
 *  - the server keeps the ciphertext, the suite in the clear and two numbers, and
 *    the event carries ids and numbers only.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "keyring-publish-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES ('user-1', 't1', 1, 't', 'u')`,
  ).run();
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];
function committed(name: string): { reads: Rows[] } {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  for (const [i, op] of VECTORS[name].entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`statement ${i} failed: ${String(e)}`);
    }
  }
  db.exec("COMMIT");
  return { reads };
}
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, any>;
const recordOf = (r: { reads: Rows[] }) => r.reads[r.reads.length - 1][0];
const keyring = () =>
  all(`SELECT user_id, epoch, version, suite FROM profile_keyrings`)[0] as
    Record<string, unknown> | undefined;
const events = () =>
  all(`SELECT seq, type, data FROM events WHERE topic = 'user/user-1/profile' ORDER BY seq`).map(
    e => ({ seq: e.seq, type: e.type, data: json(e.data) }),
  );
const profileAt = (epoch: number, version = 1) =>
  db
    .prepare(`INSERT OR REPLACE INTO profiles VALUES ('user-1', ?, ?, 'f', 'c')`)
    .run(epoch, version);

describe("the keyring is a compare-and-set on its own version", () => {
  test("a first keyring is stored at version 1 for the profile's epoch, and tells the owner's topic ids only", () => {
    profileAt(1);

    const r = committed("a first keyring at epoch 1");

    expect(recordOf(r).applied).toBe(1);
    expect(json(recordOf(r).answer)).toEqual({ result: { version: 1, server_seq: 1 } });
    expect(keyring()).toEqual({ user_id: "user-1", epoch: 1, version: 1, suite: 1 });
    const ev = events();
    expect(ev).toHaveLength(1);
    expect(ev[0].type).toBe("keyring.updated");
    // MUTATION: content in the event — the events log keeps it for a week.
    expect(Object.keys(ev[0].data).sort()).toEqual([
      "epoch",
      "server_timestamp",
      "user_id",
      "version",
    ]);
  });

  test("a second keyring over the first moves its version by one", () => {
    profileAt(1);
    committed("a first keyring at epoch 1");

    const r = committed("a second keyring over the first");

    expect(recordOf(r).applied).toBe(1);
    expect(keyring()).toMatchObject({ epoch: 1, version: 2 });
    expect(events().map(e => e.seq)).toEqual([1, 2]);
  });

  test("a writer that read version 1 after it moved to 2 is refused keyring_version with the numbers, and writes nothing", () => {
    profileAt(1);
    committed("a first keyring at epoch 1");
    committed("a second keyring over the first");
    const before = all(`SELECT ciphertext FROM profile_keyrings`)[0].ciphertext;

    const r = committed("a writer that read the keyring at version 1 after it moved to 2");

    // MUTATION: the version guard dropped — the stale writer overwrites the newer keyring and its contacts' keys are lost.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "keyring_version",
        retryable: false,
        details: { reason: "keyring_version", current_version: 2, current_epoch: 1 },
      },
    });
    expect(keyring()).toMatchObject({ version: 2 });
    expect(all(`SELECT ciphertext FROM profile_keyrings`)[0].ciphertext).toBe(before);
    expect(events().map(e => e.seq)).toEqual([1, 2]);
  });

  test("a keyring sealed under an epoch the profile has left is refused keyring_epoch, not as a version", () => {
    profileAt(1);
    committed("a first keyring at epoch 1");
    committed("a second keyring over the first");
    // The profile rotated to epoch 2 (profile.publish wrote a keyring for it in its own commit).
    profileAt(2, 3);
    db.prepare(`UPDATE profile_keyrings SET epoch = 2, version = 2`).run();

    const r = committed("a writer sealed under epoch 1 after the profile rotated to 2");

    // MUTATION: the epoch term dropped — a keyring sealed under a retired root is stored over the new epoch's.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer).error.details).toEqual({
      reason: "keyring_epoch",
      current_version: 2,
      current_epoch: 2,
    });
    expect(keyring()).toMatchObject({ epoch: 2, version: 2 });
  });

  test("a keyring sealed for the new epoch lands over the old one and moves its epoch with it", () => {
    profileAt(2, 3);
    // The stored keyring is still sealed under epoch 1's root (version 2).
    db.prepare(`INSERT INTO profile_keyrings VALUES ('user-1', 1, 2, 1, 'x')`).run();

    const r = committed("a keyring sealed under the new epoch");

    expect(recordOf(r).applied).toBe(1);
    // MUTATION: the epoch left out of the update — the keyring says epoch 1 while its bytes are sealed under epoch 2's root.
    expect(keyring()).toMatchObject({ epoch: 2, version: 3 });
  });

  test("with no profile there is no keyring: the guard needs the epoch it was sealed for", () => {
    // The function refuses first; the commit's guard is the second line, for a profile that vanished in between.
    const r = committed("a first keyring at epoch 1");
    // MUTATION: the epoch term reading 0 = 0 — a keyring is stored for an account that has no profile.
    expect(recordOf(r).applied).toBe(0);
    expect(keyring()).toBeUndefined();
  });

  test("the table keeps the ciphertext, the suite in the clear and two numbers, with no clock", () => {
    const cols = (
      db.prepare(`PRAGMA table_info(profile_keyrings)`).all() as Array<{ name: string }>
    ).map(c => c.name);
    // MUTATION: an updated_at — a keyring write becomes an activity signal.
    expect(cols).toEqual(["user_id", "epoch", "version", "suite", "ciphertext"]);
    expect(() =>
      db.prepare(`INSERT INTO profile_keyrings VALUES ('u', 0, 1, 1, 'x')`).run(),
    ).toThrow();
    expect(() =>
      db.prepare(`INSERT INTO profile_keyrings VALUES ('u', 1, 0, 1, 'x')`).run(),
    ).toThrow();
    expect(() =>
      db.prepare(`INSERT INTO profile_keyrings VALUES ('u', 1, 1, 0, 'x')`).run(),
    ).toThrow();
  });
});
