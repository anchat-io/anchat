/**
 * Every avatar file has one owner, EXECUTED.
 *
 * A file stays pinned while anything names its cid, and an avatar column is
 * the client's to write: an account naming another account's attachment or
 * avatar as its own avatar kept that file pinned after its owner deleted or
 * replaced it. `oh.ClaimAvatarOps` / `oh.NotAvatarFilesOp` — written to
 * tests/vectors/avatar-files-ops.json by oramahost's avatarfiles_test.go — are
 * statements that fail on a key exactly where a rule is broken; the write's
 * Taken answers them by name.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "avatar-files-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
const CID = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

/** One commit: every statement or none; the index of the one that failed. */
function run(ops: Op[]): number | null {
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      db.prepare(op.sql).run(...((op.args ?? []) as never[]));
    } catch (e) {
      db.exec("ROLLBACK");
      if (!/constraint failed/.test(String(e))) throw e;
      return i;
    }
  }
  db.exec("COMMIT");
  return null;
}
const owners = () => db.prepare(`SELECT cid, owner FROM avatar_files`).all();

describe("avatar files", () => {
  test("an owner claims a free file, and setting it again claims nothing new", () => {
    expect(run(VECTORS["user-1 claims"])).toBeNull();
    expect(run(VECTORS["user-1 claims"])).toBeNull();

    expect(owners()).toEqual([{ cid: CID, owner: "user:user-1" }]);
  });

  test("a file another owner holds fails the write, and changes nothing", () => {
    run(VECTORS["user-1 claims"]);

    // MUTATION: the other-owner check removed — user-2's avatar names
    // user-1's file and keeps it pinned after user-1 replaces it.
    expect(run(VECTORS["user-2 claims"])).toBe(1);
    expect(owners()).toEqual([{ cid: CID, owner: "user:user-1" }]);
  });

  test("no attachment table is read by an avatar's claim or its release (migration 0309)", () => {
    // An attachment is a stored file named by its file id; an avatar is a content id. The two
    // never name one object, so a cross-check between them has nothing to hold.
    // MUTATION: a statement reading attachment_files, file_claims or message_attachments left
    // in — a check against rows that can never match, counted as a rule.
    for (const [name, ops] of Object.entries(VECTORS)) {
      for (const op of ops) {
        expect([name, /attachment_files|file_claims|message_attachments/.test(op.sql)]).toEqual([
          name,
          false,
        ]);
      }
    }
  });

  test("a write its guard refused claims nothing and checks nothing", () => {
    run(VECTORS["user-1 claims"]);

    // MUTATION: the statements not held to the write — a refused edit fails
    // on the check, answered as the wrong refusal.
    expect(run(VECTORS["user-2 claims, refused"])).toBeNull();
    expect(owners()).toEqual([{ cid: CID, owner: "user:user-1" }]);
  });

  test("a write its guard refused claims no free file", () => {
    // MUTATION: the claim not held to the write — a refused edit takes a
    // file it never set, and its real owner is refused it after.
    expect(run(VECTORS["user-2 claims, refused"])).toBeNull();
    expect(owners()).toEqual([]);
  });

  test("a user's claim is what it shows: it keeps the file in use until it moves to the release owner", () => {
    const [q] = VECTORS["is it in use"];
    const inUse = () => (db.prepare(q.sql).get(...((q.args ?? []) as never[])) as { n: number }).n;
    // The profile is a ciphertext: a profile naming the cid in a column
    // is not a thing the server can see, so nothing but a CLAIM keeps a file.
    // MUTATION: any row of avatar_files counting — a file being let go is held.
    expect(inUse()).toBe(0);

    run(VECTORS["user-2 claims"]);
    expect(inUse()).toBe(1);

    // Its owner moved on: the superseding commit moves the claim, which keeps nothing.
    db.exec(`UPDATE avatar_files SET owner = 'release:user:user-2' WHERE owner = 'user:user-2'`);
    expect(inUse()).toBe(0);
  });

  test("the release reads the files released to the owner, and shows none of the files it still shows", () => {
    const replaced = () => {
      const [q] = VECTORS["user-1 replaced avatars"];
      return (
        db.prepare(q.sql).all(...((q.args ?? []) as never[])) as { cid: string; owner: string }[]
      ).map(r => `${r.owner}/${r.cid}`);
    };
    // Two of user-1's devices changed the avatar at once, from X: one to Y, one to
    // Z (which landed last). Each commit moved the claim it replaced.
    const X = CID;
    const Y = "bafkreiyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy";
    const Z = "bafkreizzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
    db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES (?, 'release:user:user-1')`).run(X);
    db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES (?, 'release:user:user-1')`).run(Y);
    db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES (?, 'user:user-1')`).run(Z);

    // MUTATION: a query that reads the owner's own claims (what it shows) — Z is unpinned.
    // MUTATION: a job naming the file read before its commit — Y, which neither change
    // replaced as read, stays pinned for good.
    expect(replaced().sort()).toEqual(
      [`release:user:user-1/${X}`, `release:user:user-1/${Y}`].sort(),
    );
  });

  test("two groups may show the same public image; a user's file stays its own", () => {
    // MUTATION: one owner per file for groups too — a second group with the
    // same photo is refused and rolled back.
    expect(run(VECTORS["group-1 claims"])).toBeNull();
    expect(run(VECTORS["group-2 claims"])).toBeNull();
    // A user cannot take a group's image as its own avatar, nor a group a user's.
    expect(run(VECTORS["user-1 claims"])).toBe(1);
    db.exec(`DELETE FROM avatar_files`);
    run(VECTORS["user-1 claims"]);
    expect(run(VECTORS["group-1 claims"])).toBe(1);
  });

  test("the unpin of a replaced avatar releases only a file its owner claimed and nothing else holds", () => {
    const state = (name: string) => {
      const [q] = VECTORS[name];
      return db.prepare(q.sql).get(...((q.args ?? []) as never[]));
    };
    // Never claimed — a profile that once named another's file.
    // MUTATION: the owner left out of the job — it releases any file a
    // profile ever named, another account's attachment among them.
    expect(state("user-1 unpin state")).toEqual({ owned: 0, shows: 0, used: 0 });
    // Claimed, by another: still never this owner's to release.
    run(VECTORS["group-1 claims"]);
    expect(state("user-1 unpin state")).toMatchObject({ owned: 0 });
    db.exec(`DELETE FROM avatar_files`);

    // A claim the account holds is a file it shows: nothing to release.
    run(VECTORS["user-1 claims"]);
    expect(state("user-1 unpin state")).toEqual({ owned: 1, shows: 1, used: 1 });

    // Replaced: the claim moved to the release owner, which shows and holds nothing.
    run(VECTORS["user-1 supersedes"]);
    expect(state("release-1 unpin state")).toEqual({ owned: 1, shows: 0, used: 0 });
  });

  test("a group's replaced image stays while another group shows it, and only its own claim goes", () => {
    run(VECTORS["group-1 claims"]);
    run(VECTORS["group-2 claims"]);
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, avatar_url)
             VALUES ('group-2', 'GROUP', 'u', 't', 't', 'ipfs://${CID}')`);
    const [q] = VECTORS["group-1 unpin state"];
    expect(db.prepare(q.sql).get(...((q.args ?? []) as never[]))).toEqual({
      owned: 1,
      shows: 0,
      used: 1,
    });

    run(VECTORS["group-1 drops its claim"]);
    // MUTATION: every claim of the file dropped — group-2's image loses its owner.
    expect(owners()).toEqual([{ cid: CID, owner: "conversation:group-2" }]);
  });

  describe("a deleted group", () => {
    const A = "group-1";
    const state = (name: string) => {
      const [q] = VECTORS[name];
      return db.prepare(q.sql).get(...((q.args ?? []) as never[]));
    };
    const replaced = (name: string) => {
      const [q] = VECTORS[name];
      return (db.prepare(q.sql).all(...((q.args ?? []) as never[])) as { cid: string }[]).map(
        r => r.cid,
      );
    };
    const inUse = () => {
      const [q] = VECTORS["is it in use"];
      return (db.prepare(q.sql).get(...((q.args ?? []) as never[])) as { n: number }).n;
    };
    const group = (id: string, deleted: boolean) =>
      db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, public_avatar_cid, deleted_at)
               VALUES ('${id}', 'GROUP', 'u', 't', 't', '${CID}', ${deleted ? "'t'" : "NULL"})`);

    test("shows nothing: its file is released although its row still names it", () => {
      run(VECTORS["group-1 claims"]);
      group(A, false);

      // Live: shown, so nothing to release.
      expect(replaced("group-1 replaced avatars")).toEqual([]);
      expect(state("group-1 unpin state")).toEqual({ owned: 1, shows: 1, used: 1 });

      db.exec(`UPDATE conversations SET deleted_at = 't' WHERE conversation_id = '${A}'`);

      // MUTATION: ownerShowsSQL without the deletion — the job finds nothing
      // to release, and the avatar stays pinned for good.
      expect(replaced("group-1 replaced avatars")).toEqual([CID]);
      // MUTATION: avatarInUseSQL without it — the deleted group holds its own
      // file, which is then never unpinned.
      expect(state("group-1 unpin state")).toEqual({ owned: 1, shows: 0, used: 0 });
      expect(inUse()).toBe(0);
    });

    test("a file another live group shows stays pinned, and only the deleted group's claim goes", () => {
      run(VECTORS["group-1 claims"]);
      run(VECTORS["group-2 claims"]);
      group(A, true);
      group("group-2", false);

      expect(state("group-1 unpin state")).toEqual({ owned: 1, shows: 0, used: 1 });
      run(VECTORS["group-1 drops its claim"]);
      expect(owners()).toEqual([{ cid: CID, owner: "conversation:group-2" }]);
    });

    test("a deleted group's claim is dropped, since it shows nothing", () => {
      run(VECTORS["group-1 claims"]);
      group(A, true);

      // MUTATION: the drop guarded by the group's columns alone — the claim of
      // a deleted group is never dropped and the job runs on every sweep.
      run(VECTORS["group-1 drops its claim"]);
      expect(owners()).toEqual([]);
    });
  });

  test("a claim is dropped only while its owner does not show the file", () => {
    run(VECTORS["user-1 claims"]);
    run(VECTORS["user-1 drops its claim"]);
    // MUTATION: the drop not guarded — an owner who shows it loses its claim.
    expect(owners()).toEqual([{ cid: CID, owner: "user:user-1" }]);
    // A file released to the owner is dropped.
    db.exec(`UPDATE avatar_files SET owner = 'release:user:user-1'`);
    run(VECTORS["release-1 drops its claim"]);
    expect(owners()).toEqual([]);
  });

  describe("a user's avatar is superseded, shown again, or left with its account", () => {
    test("the supersede moves the owner's own claim of the file, and only where the write applied", () => {
      run(VECTORS["user-1 claims"]);
      run(VECTORS["user-1 supersedes, refused"]);
      expect(owners()).toEqual([{ cid: CID, owner: "user:user-1" }]);
      run(VECTORS["user-1 supersedes"]);
      // MUTATION: the guard dropped — a refused write releases the file.
      expect(owners()).toEqual([{ cid: CID, owner: "release:user:user-1" }]);
    });

    test("the supersede of a file the account never claimed moves nothing", () => {
      run(VECTORS["user-2 claims"]);
      run(VECTORS["user-1 supersedes"]);
      // MUTATION: the owner term dropped — user-1 releases user-2's file.
      expect(owners()).toEqual([{ cid: CID, owner: "user:user-2" }]);
    });

    test("a file shown again drops its release row and is the owner's claim again", () => {
      run(VECTORS["user-1 claims"]);
      run(VECTORS["user-1 supersedes"]);
      expect(run(VECTORS["user-1 reclaims"])).toBeNull();
      // MUTATION: no drop first — the claim meets its own release row and fails.
      expect(owners()).toEqual([{ cid: CID, owner: "user:user-1" }]);
    });

    test("a file another owner holds still fails the re-claim", () => {
      run(VECTORS["user-2 claims"]);
      expect(run(VECTORS["user-1 reclaims"])).not.toBeNull();
    });

    test("the release owner's file is unpinned: it shows nothing, and holds nothing", () => {
      run(VECTORS["user-1 claims"]);
      run(VECTORS["user-1 supersedes"]);
      const [q] = VECTORS["release-1 unpin state"];
      expect(db.prepare(q.sql).get(...((q.args ?? []) as never[]))).toEqual({
        owned: 1,
        shows: 0,
        used: 0,
      });
    });

    test("the vanish moves every claim the account holds, and no one else's", () => {
      run(VECTORS["user-1 claims"]);
      db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES ('other', 'user:user-1')`).run();
      db.prepare(`INSERT INTO avatar_files (cid, owner) VALUES ('mine', 'user:user-2')`).run();
      run(VECTORS["user-1 vanishes"]);
      expect(owners()).toEqual(
        expect.arrayContaining([
          { cid: CID, owner: "release:user:user-1" },
          { cid: "other", owner: "release:user:user-1" },
          { cid: "mine", owner: "user:user-2" },
        ]),
      );
      expect(owners()).toHaveLength(3);
    });
  });
});
