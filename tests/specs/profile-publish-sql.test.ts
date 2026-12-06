/**
 * profile.publish's commit, EXECUTED.
 *
 * The exact statements serverless/profile-publish commits — written to
 * tests/vectors/profile-publish-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run in sequence against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule:
 *
 *  - the version is a compare-and-set: a writer that read an older version is
 *    refused `profile_version` in the commit's own guard, with the numbers it
 *    needs to rebuild, and writes neither a profile nor an event;
 *  - the epoch is the stored one or the next, refused `profile_epoch` otherwise;
 *  - the profile has no clock and no author, and `users.updated_at` never moves;
 *  - the avatar file is claimed in the commit, the one it replaces moves to the
 *    release owner, and a file another owner holds fails the whole commit.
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
      readFileSync(join(ROOT, "tests", "vectors", "profile-publish-ops.json"), "utf8"),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
const CID_A = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ";
const CID_B = "QmSnuWmxptJZdLJpKRarxBMS2Ju2oANVrgbr2xWbie9b2D";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES ('user-1', 't1', 1, 't', 'u')`,
  ).run();
  // The account's roster head is version 1 (the blobs name it), and the signing
  // device's credential is stored (its public keys are kept beside the profile).
  db.prepare(
    `INSERT INTO device_rosters (user_id, roster_version, roster_blob, account_sig, created_at, cosig) VALUES ('user-1', 1, 'b', 's', 't', 'c')`,
  ).run();
  db.prepare(
    `INSERT INTO device_credentials (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at, suite) VALUES ('user-1', 'ios-phone', 'ed', 'x', 'm', 's', 't', 'e', 1)`,
  ).run();
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];
function committed(name: string): { reads: Rows[] } {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  const ops = VECTORS[name];
  for (const [i, op] of ops.entries()) {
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
const profile = () => all(`SELECT user_id, epoch, version FROM profiles`)[0];
const events = () =>
  all(`SELECT seq, type, data FROM events WHERE topic = 'user/user-1/profile' ORDER BY seq`).map(
    e => ({
      seq: e.seq,
      type: e.type,
      data: json(e.data),
    }),
  );
const claims = () => all(`SELECT cid, owner FROM avatar_files ORDER BY cid, owner`);

describe("the profile is a compare-and-set on its version", () => {
  test("a first publish stores the pair at version 1 and tells the owner's topic, ids only", () => {
    const r = committed("a first publish");

    expect(recordOf(r).applied).toBe(1);
    expect(json(recordOf(r).answer)).toEqual({ result: { version: 1, server_seq: 1 } });
    expect(profile()).toEqual({ user_id: "user-1", epoch: 1, version: 1 });
    const stored = all(`SELECT full_blob, card_blob FROM profiles`)[0];
    expect(String(stored.full_blob).length).toBeGreaterThan(1000);
    expect(String(stored.card_blob)).not.toBe(stored.full_blob);
    const ev = events();
    expect(ev).toHaveLength(1);
    expect(ev[0].type).toBe("profile.updated");
    // MUTATION: content in the event — the events log keeps it for a week.
    expect(Object.keys(ev[0].data).sort()).toEqual([
      "epoch",
      "server_timestamp",
      "user_id",
      "version",
    ]);
  });

  test("keeps no clock and no author: the table's columns, and a user row that does not move", () => {
    committed("a first publish");
    // MUTATION: an updated_at on profiles — an edit becomes an activity signal.
    const cols = (db.prepare(`PRAGMA table_info(profiles)`).all() as Array<{ name: string }>).map(
      c => c.name,
    );
    expect(cols).toEqual(["user_id", "epoch", "version", "full_blob", "card_blob"]);
    expect(all(`SELECT updated_at FROM users WHERE user_id = 'user-1'`)[0].updated_at).toBe("u");
  });

  test("a second publish at the stored version moves it by one", () => {
    committed("a first publish");
    const r = committed("a second publish at version 1");
    expect(recordOf(r).applied).toBe(1);
    expect(profile()).toMatchObject({ epoch: 1, version: 2 });
    expect(events().map(e => e.seq)).toEqual([1, 2]);
  });

  test("a writer that read version 1 after it moved to 2 is refused profile_version with the numbers, and writes nothing", () => {
    committed("a first publish");
    committed("a second publish at version 1");
    const before = all(`SELECT full_blob FROM profiles`)[0].full_blob;

    const r = committed("a writer that read version 1 after it moved to 2");

    // MUTATION: the version guard dropped — the stale writer overwrites the newer profile.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "profile_version",
        retryable: false,
        details: {
          reason: "profile_version",
          current_version: 2,
          current_epoch: 1,
          current_roster_version: 1,
        },
      },
    });
    expect(profile()).toMatchObject({ epoch: 1, version: 2 });
    expect(all(`SELECT full_blob FROM profiles`)[0].full_blob).toBe(before);
    // And no event: a refused write tells nobody.
    expect(events().map(e => e.seq)).toEqual([1, 2]);
  });

  test("a rotation takes the next epoch; a publish whose epoch is neither the stored nor the next is profile_epoch", () => {
    committed("a first publish");
    committed("a second publish at version 1");
    const r = committed("a rotation to epoch 2 at version 2");
    expect(recordOf(r).applied).toBe(1);
    expect(profile()).toMatchObject({ epoch: 2, version: 3 });
  });

  test("an epoch the stored one does not allow is refused under its own name, not as a version", () => {
    // The stored profile stands at version 2 but epoch 5: a rotation to epoch 2
    // passes the version guard and fails the epoch one.
    db.prepare(`INSERT INTO profiles VALUES ('user-1', 5, 2, 'f', 'c')`).run();
    const r = committed("a rotation to epoch 2 at version 2");
    // MUTATION: the epoch term dropped — a client burns or rewinds epochs.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer).error.details).toEqual({
      reason: "profile_epoch",
      current_version: 2,
      current_epoch: 5,
      current_roster_version: 1,
      current_keyring_version: 0,
    });
    expect(profile()).toMatchObject({ epoch: 5, version: 2 });
  });
});

const keyring = () =>
  all(`SELECT user_id, epoch, version, suite, length(ciphertext) AS n FROM profile_keyrings`)[0];

describe("a rotation writes the keyring in the same commit as the new epoch", () => {
  function upToVersion2() {
    committed("a first publish");
    committed("a second publish at version 1");
  }

  test("the new epoch and its keyring land together, and the event carries neither", () => {
    upToVersion2();
    expect(keyring()).toBeUndefined();

    const r = committed("a rotation to epoch 2 at version 2");

    expect(recordOf(r).applied).toBe(1);
    expect(profile()).toMatchObject({ epoch: 2, version: 3 });
    // MUTATION: the keyring left out of the commit, or written at the OLD epoch —
    // a new device opens a profile at epoch 2 with a keyring sealed under epoch 1's root.
    expect(keyring()).toEqual({ user_id: "user-1", epoch: 2, version: 1, suite: 1, n: 88 });
    const last = events().at(-1)!;
    expect(last.type).toBe("profile.updated");
    expect(JSON.stringify(last.data)).not.toContain("keyring");
  });

  test("a second rotation moves the keyring to the next epoch at the next version", () => {
    upToVersion2();
    committed("a rotation to epoch 2 at version 2");

    const r = committed("a second rotation over the first keyring");

    expect(recordOf(r).applied).toBe(1);
    expect(profile()).toMatchObject({ epoch: 3, version: 4 });
    expect(keyring()).toMatchObject({ epoch: 3, version: 2 });
  });

  test("a rotation that lost the keyring's version is refused keyring_version and writes NOTHING: not the epoch, not the profile, not an event", () => {
    upToVersion2();
    // Another device wrote the keyring (version 1, epoch 1) after this one read it at 0.
    db.prepare(`INSERT INTO profile_keyrings VALUES ('user-1', 1, 1, 1, 'other-device')`).run();
    const eventsBefore = events().length;

    const r = committed("a rotation that read the keyring at version 0 after it moved to 1");

    // MUTATION: the keyring term dropped from the guard — the epoch moves and the keyring is lost or overwritten.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer).error.details).toEqual({
      reason: "keyring_version",
      current_version: 2,
      current_epoch: 1,
      current_roster_version: 1,
      current_keyring_version: 1,
    });
    expect(profile()).toMatchObject({ epoch: 1, version: 2 });
    expect(keyring()).toMatchObject({ epoch: 1, version: 1, n: 12 });
    expect(events()).toHaveLength(eventsBefore);
  });

  test("a writer stale on both the profile and the keyring is told the profile's version first", () => {
    upToVersion2();
    committed("a rotation to epoch 2 at version 2");

    const r = committed("a rotation that read the keyring at version 0 after it moved to 1");

    // MUTATION: the keyring named first — the client rebuilds for the keyring and is refused again for the profile.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer).error.details).toEqual({
      reason: "profile_version",
      current_version: 3,
      current_epoch: 2,
      current_roster_version: 1,
      current_keyring_version: 1,
    });
    expect(keyring()).toMatchObject({ epoch: 2, version: 1 });
  });
});

describe("the blobs name the roster head, and the signer's keys are kept", () => {
  test("a first publish keeps the signing device's public keys beside the profile", () => {
    committed("a first publish");
    // MUTATION: the keys not kept — a reader of a profile whose signer is removed later has
    // nothing to judge it by (the revocation deletes the credential).
    expect(
      all(
        `SELECT user_id, device_id, suite, ed25519_pub, x25519_pub, mlkem_pub FROM profile_signer_keys`,
      ),
    ).toEqual([
      {
        user_id: "user-1",
        device_id: "ios-phone",
        suite: 1,
        ed25519_pub: "ed",
        x25519_pub: "x",
        mlkem_pub: "m",
      },
    ]);
  });

  test("a roster that moved between the check and the commit refuses the publish by name and writes nothing", () => {
    db.prepare(
      `INSERT INTO device_rosters (user_id, roster_version, roster_blob, account_sig, created_at, cosig) VALUES ('user-1', 2, 'b', 's', 't', 'c')`,
    ).run();
    const r = committed("a first publish");
    // MUTATION: the roster head dropped from the guard — a blob lands under a roster that is
    // no longer the head.
    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer).error.details).toMatchObject({
      reason: "profile_roster_version_not_head",
      current_roster_version: 2,
    });
    expect(profile()).toBeUndefined();
    expect(all(`SELECT * FROM profile_signer_keys`)).toEqual([]);
  });
});

const escrow = () =>
  all(`SELECT user_id, epoch, suite, length(sealed) AS n FROM profile_escrows`)[0];

describe("the escrow lands with the epoch it belongs to, or not at all", () => {
  test("the first publish writes the escrow of epoch 1 in its own commit", () => {
    const r = committed("a first publish");
    expect(recordOf(r).applied).toBe(1);
    // MUTATION: the escrow left out of the commit — a recovery finds no escrow for a profile.
    expect(escrow()).toEqual({ user_id: "user-1", epoch: 1, suite: 1, n: 2048 });
    // No clock and no author on the escrow either.
    const cols = (
      db.prepare(`PRAGMA table_info(profile_escrows)`).all() as Array<{ name: string }>
    ).map(c => c.name);
    expect(cols).toEqual(["user_id", "epoch", "suite", "sealed"]);
  });

  test("an ordinary publish leaves the escrow where it is; a rotation overwrites it at the new epoch", () => {
    committed("a first publish");
    committed("a second publish at version 1");
    expect(escrow()).toMatchObject({ epoch: 1 });
    committed("a rotation to epoch 2 at version 2");
    // MUTATION: the escrow written at the OLD epoch, or a second row — a recovery opens a root
    // the published profile is not sealed under.
    expect(all(`SELECT epoch FROM profile_escrows`)).toEqual([{ epoch: 2 }]);
  });

  test("a rotation refused by the guard writes no escrow: escrow and epoch land together or neither does", () => {
    committed("a first publish");
    committed("a second publish at version 1");
    db.prepare(`INSERT INTO profile_keyrings VALUES ('user-1', 1, 1, 1, 'other-device')`).run();

    const r = committed("a rotation that read the keyring at version 0 after it moved to 1");

    expect(recordOf(r).applied).toBe(0);
    // MUTATION: the escrow upsert outside `applied` — an escrow of epoch 2 beside a profile at 1.
    expect(escrow()).toMatchObject({ epoch: 1 });
  });
});

describe("the avatar file the profile shows", () => {
  function upToVersion3() {
    committed("a first publish");
    committed("a second publish at version 1");
    committed("a rotation to epoch 2 at version 2");
  }

  test("is claimed in the commit as the account's own", () => {
    upToVersion3();
    committed("an avatar set");
    expect(claims()).toEqual([{ cid: CID_A, owner: "user:user-1" }]);
  });

  test("a replaced file moves to the release owner, and the job is owed", () => {
    upToVersion3();
    committed("an avatar set");
    committed("an avatar replaced");
    // MUTATION: the old claim left under the account — the file is never let go.
    expect(claims()).toEqual([
      { cid: CID_B, owner: "user:user-1" },
      { cid: CID_A, owner: "release:user:user-1" },
    ]);
    const owed = all(`SELECT kind, event_type, part FROM fanout_owed WHERE kind = 'job'`);
    expect(owed).toEqual([
      { kind: "job", event_type: "storage.unpin-superseded", part: "user:user-1" },
    ]);
  });

  test("a file shown again before the job runs is the account's again, and its release row is gone", () => {
    upToVersion3();
    committed("an avatar set");
    committed("an avatar replaced");
    committed("the first avatar back");
    // MUTATION: the alias kept — the job would unpin a file the account shows.
    expect(claims()).toEqual([
      { cid: CID_B, owner: "release:user:user-1" },
      { cid: CID_A, owner: "user:user-1" },
    ]);
  });

  test("an avatar removed releases the file it showed", () => {
    upToVersion3();
    committed("an avatar set");
    committed("an avatar replaced");
    committed("the first avatar back");
    committed("the avatar removed");
    expect(claims()).toEqual([
      { cid: CID_B, owner: "release:user:user-1" },
      { cid: CID_A, owner: "release:user:user-1" },
    ]);
  });

  test("a file another owner holds fails the whole commit: nothing of the publish stands", () => {
    upToVersion3();
    db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES (?, 'user:someone-else')`).run(CID_A);
    // MUTATION: the ownership check dropped — an account names another's file as its own avatar.
    expect(() => committed("an avatar set")).toThrow(/statement \d+ failed/);
    expect(profile()).toMatchObject({ epoch: 2, version: 3 });
    expect(claims()).toEqual([{ cid: CID_A, owner: "user:someone-else" }]);
  });

  test("a claim the account never held releases nothing: only the account's own row is moved", () => {
    upToVersion3();
    committed("an avatar set");
    // The file named as "the previous one" is another account's by now.
    db.prepare(`UPDATE avatar_files SET owner = 'user:someone-else' WHERE cid = ?`).run(CID_A);
    committed("an avatar replaced");
    // MUTATION: the supersede statement without its owner term moves another account's claim.
    expect(claims()).toEqual([
      { cid: CID_B, owner: "user:user-1" },
      { cid: CID_A, owner: "user:someone-else" },
    ]);
  });
});
