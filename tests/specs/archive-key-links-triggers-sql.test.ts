/**
 * A LINK OUTLIVES ITS WRITER, AND STOPS NAMING AN ACCOUNT THAT IS GONE — the
 * trigger of `archive_key_links`, EXECUTED on db/schema.server.sql.
 *
 * A link (an older archive key sealed under a newer one) is the group's, like a
 * message: whoever holds the newer key needs it whether or not the member that filed
 * it is still there. So nothing removes a link when its writer leaves, is removed,
 * or when the group ends. What a link must not do is keep an account's id after the
 * account is gone. No function that ends an account names this table; the schema
 * does it for all of them: when an account's LAST device credential is deleted, its
 * links are rewritten to an empty writer, in that same commit.
 *
 * AND A READER THAT PAGES LOSES NOTHING TO IT. Links are served in the order filed
 * (`seq`), a page at a time from the last place served. A rewritten row keeps its
 * place. Where two gone writers filed the same pair one row is enough, and the one
 * deleted is always the EARLIER of the two — so the pair stays reachable from any
 * place a reader stands at, and the highest seq is never freed for a new row to take
 * behind a reader's back.
 *
 * Each case runs the statement the function itself runs — read from its vectors, or
 * from its source where no vector holds it — and holds which rows changed and, as
 * much the rule, which did not.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const vectors = <T>(name: string) =>
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", name), "utf8")) as T;
/** The read archivekey.links serves from: a blanked row must still be in it. */
const [READ] = vectors<{ sql: string; args: unknown[] }[]>("archivekey-links-ops.json");

let db: DatabaseSync;
/** The seqs of the fixture's rows, in the order filed. */
let seq: { mineCB: number; mineBA: number; mineFar: number; theirsCB: number };
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // user-1 holds two devices, other holds one; both filed the pair C→B in g-1
  // (user-1 first), user-1 also B→A there and C→B in g-2.
  device("user-1", "phone");
  device("user-1", "tablet");
  device("other", "phone-o");
  seq = {
    mineCB: link("g-1", "C", "B", "user-1"),
    mineBA: link("g-1", "B", "A", "user-1"),
    mineFar: link("g-2", "C", "B", "user-1"),
    theirsCB: link("g-1", "C", "B", "other"),
  };
});
afterEach(() => db.close());

function device(u: string, d: string) {
  db.prepare(
    `INSERT INTO device_credentials
       (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at)
     VALUES (?, ?, 'e', 'x', 'm', 's', 't', 't')`,
  ).run(u, d);
}
/** Files a link and returns its seq. */
const link = (g: string, key: string, prev: string, u: string) =>
  Number(
    db
      .prepare(
        `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(g, key, prev, u, `sealed by ${u}`).lastInsertRowid,
  );
/** The rows that stand, as "conversation key>older writer=sealed". */
const links = () =>
  (
    db
      .prepare(
        `SELECT conversation_id || ' ' || key_id || '>' || prev_key_id || ' ' || user_id || '=' || sealed AS at
           FROM archive_key_links ORDER BY conversation_id, key_id, prev_key_id, user_id`,
      )
      .all() as { at: string }[]
  ).map(r => r.at);
const EVERY = [
  "g-1 B>A user-1=sealed by user-1",
  "g-1 C>B other=sealed by other",
  "g-1 C>B user-1=sealed by user-1",
  "g-2 C>B user-1=sealed by user-1",
];
/** After user-1 is gone: its three rows stand, under no name. */
const USER_1_GONE = [
  "g-1 B>A =sealed by user-1",
  "g-1 C>B =sealed by user-1",
  "g-1 C>B other=sealed by other",
  "g-2 C>B =sealed by user-1",
];
/** What a reader at `after` is served of the keys named, as [seq, sealed]. */
const served = (g: string, keys: string[], after = 0) =>
  (
    db.prepare(READ.sql).all(g, JSON.stringify(keys), after, READ.args[3] as number) as {
      seq: number;
      sealed: string;
    }[]
  ).map(r => [r.seq, r.sealed]);
const highest = () =>
  (db.prepare(`SELECT MAX(seq) AS seq FROM archive_key_links`).get() as { seq: number }).seq;

test("the fixture: four links, two writers, filed in order", () => {
  expect(links()).toEqual(EVERY);
  expect([seq.mineCB, seq.mineBA, seq.mineFar, seq.theirsCB]).toEqual([1, 2, 3, 4]);
});

describe("an account that vanishes", () => {
  // account.vanish deletes every device credential of the account in one statement.
  // No vector holds that statement, so it is read from the function's source and
  // run here as written; the trigger does the rest. The vanish commit therefore
  // carries no statement of its own for this table.
  const SOURCE = readFileSync(join(ROOT, "serverless", "account-vanish", "function.go"), "utf8");
  const VANISH_CREDENTIALS =
    /oh\.Exec\(`(DELETE FROM device_credentials WHERE user_id = \?)`, req\.UserID\)/.exec(
      SOURCE,
    )?.[1];
  const vanish = (u: string) => db.prepare(VANISH_CREDENTIALS!).run(u);
  // And the statement that stamps its memberships, which its vectors do hold.
  const VANISH_MEMBERSHIPS = vectors<{ sql: string; args: unknown[] }[]>(
    "account-vanish-peers-ops.json",
  ).find(op => op.sql.startsWith("UPDATE conversation_participants SET left_at = ?"));

  test("its credentials' delete leaves its links standing under no name, and touches no one else's", () => {
    // A vanish that stopped deleting the credentials would leave this trigger nothing to fire on.
    expect(VANISH_CREDENTIALS).toBe("DELETE FROM device_credentials WHERE user_id = ?");

    vanish("user-1");

    // MUTATION: the trigger dropped — a vanished account's id stays in every group it ever linked a key in.
    // MUTATION: the rows deleted instead — the history only that member linked goes dark for the group.
    expect(links()).toEqual(USER_1_GONE);
  });

  test("the blanked links are still served to the group, each at the place it was filed", () => {
    vanish("user-1");

    expect(served("g-1", ["C", "B"])).toEqual([
      [seq.mineCB, "sealed by user-1"],
      [seq.mineBA, "sealed by user-1"],
      [seq.theirsCB, "sealed by other"],
    ]);
    expect(served("g-2", ["C"])).toEqual([[seq.mineFar, "sealed by user-1"]]);
    // A reader already past a blanked row is not served it again, and misses nothing after it.
    expect(served("g-1", ["C", "B"], seq.mineBA)).toEqual([[seq.theirsCB, "sealed by other"]]);
  });

  test("the statement that ends its memberships changes no link", () => {
    for (const g of ["g-1", "g-2"]) member("user-1", g);
    expect(VANISH_MEMBERSHIPS?.args[VANISH_MEMBERSHIPS.args.length - 1]).toBe("user-1");

    db.prepare(VANISH_MEMBERSHIPS!.sql).run(...(VANISH_MEMBERSHIPS!.args as never[]));

    expect(links()).toEqual(EVERY);
  });

  test("an account with no link vanishes without touching the table", () => {
    device("third", "phone-t");
    vanish("third");
    expect(links()).toEqual(EVERY);
  });

  describe("two gone writers of one pair collapse to one row: the one filed later", () => {
    const COLLAPSED = [
      "g-1 B>A =sealed by user-1",
      "g-1 C>B =sealed by other",
      "g-2 C>B =sealed by user-1",
    ];

    test.each([
      ["the earlier writer goes first", ["user-1", "other"]],
      ["the later writer goes first", ["other", "user-1"]],
    ])("%s", (_, order) => {
      vanish(order[0]);
      // MUTATION: a plain UPDATE — the second writer's row collides with the first's on the empty writer and the vanish commit fails.
      expect(() => vanish(order[1])).not.toThrow();

      // MUTATION: the rename alone, with no delete before it — whichever writer goes second keeps its row, and when that is the earlier row the later one is deleted.
      expect(links()).toEqual(COLLAPSED);
      // The pair's one row stands at the place the later row was filed.
      expect(served("g-1", ["C"])).toEqual([[seq.theirsCB, "sealed by other"]]);
    });

    test.each([
      ["the earlier writer goes first", ["user-1", "other"]],
      ["the later writer goes first", ["other", "user-1"]],
    ])("a reader at any place still reaches the pair (%s)", (_, order) => {
      // Before anyone goes, a reader stands after the earlier row, having been served it.
      const between = seq.mineCB;
      vanish(order[0]);
      vanish(order[1]);

      // The row it passed is gone and the pair is still ahead of it, once.
      expect(served("g-1", ["C"], between)).toEqual([[seq.theirsCB, "sealed by other"]]);
      // A reader that had passed both was served both, and is served nothing again.
      expect(served("g-1", ["C"], seq.theirsCB)).toEqual([]);
      // A reader at the start is served the pair once.
      expect(served("g-1", ["C"], 0)).toHaveLength(1);
    });

    test.each([
      ["the earlier writer goes first", ["user-1", "other"]],
      ["the later writer goes first", ["other", "user-1"]],
    ])(
      "the highest row is never the one deleted, so no seq is given out twice (%s)",
      (_, order) => {
        const top = highest();
        expect(top).toBe(seq.theirsCB);
        vanish(order[0]);
        vanish(order[1]);

        // MUTATION: the later row deleted — the table's highest seq is freed, the next link filed takes it, and a reader whose place is that seq never sees the new link.
        expect(highest()).toBe(top);
        const next = link("g-1", "D", "C", "user-9");
        expect(next).toBeGreaterThan(top);
        expect(served("g-1", ["D"], top)).toEqual([[next, "sealed by user-9"]]);
      },
    );

    test("a third writer of the pair, gone last, leaves its own row: again the latest filed", () => {
      device("third", "phone-t");
      const thirds = link("g-1", "C", "B", "third");
      vanish("other");
      vanish("user-1");

      vanish("third");

      expect(links()).toEqual([
        "g-1 B>A =sealed by user-1",
        "g-1 C>B =sealed by third",
        "g-2 C>B =sealed by user-1",
      ]);
      expect(highest()).toBe(thirds);
    });

    test("a writer that still stands keeps its own row beside the nameless one", () => {
      vanish("user-1");
      expect(links()).toContain("g-1 C>B other=sealed by other");
      expect(links()).toContain("g-1 C>B =sealed by user-1");
    });
  });
});

describe("a device removed without the account going", () => {
  // A removal deletes one credential (the purge's own statement, from its vectors).
  const REMOVE = vectors<{ ops: { sql: string }[] }[]>("revoke-purge-ops.json")
    .flatMap(v => v.ops)
    .find(op => op.sql.startsWith("DELETE FROM device_credentials"))!.sql;

  test("the purge's statement names one device of one account", () => {
    expect(REMOVE).toBe("DELETE FROM device_credentials WHERE user_id = ? AND device_id = ?");
  });

  test("while another device of the account stands, its links keep its name", () => {
    db.prepare(REMOVE).run("user-1", "tablet");
    // MUTATION: the WHEN clause dropped — removing one phone of two unnames every link the account filed.
    expect(links()).toEqual(EVERY);
  });

  test("its LAST device removed blanks its links too: an account with no device is treated as gone", () => {
    db.prepare(REMOVE).run("user-1", "tablet");
    db.prepare(REMOVE).run("user-1", "phone");

    // The links stay; the account, should it add a device again, files its own rows anew.
    expect(links()).toEqual(USER_1_GONE);
  });

  test("another account's last device does not blank this account's links", () => {
    db.prepare(REMOVE).run("other", "phone-o");
    // MUTATION: the account left out of the trigger's WHEN or WHERE.
    expect(links()).toEqual([
      "g-1 B>A user-1=sealed by user-1",
      "g-1 C>B =sealed by other",
      "g-1 C>B user-1=sealed by user-1",
      "g-2 C>B user-1=sealed by user-1",
    ]);
  });
});

function member(u: string, g: string) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', 'ACCEPTED')`,
  ).run(`${g}:${u}`, g, u);
}

describe("a member whose place in the group ends keeps its links", () => {
  beforeEach(() => {
    for (const g of ["g-1", "g-2"]) member("user-1", g);
    member("other", "g-1");
  });

  test("a leave or a removal (left_at stamped)", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 't2', server_seq = 4 WHERE user_id = 'user-1'`,
    );
    expect(links()).toEqual(EVERY);
  });

  test.each(["PENDING", "DECLINED", "WITHDRAWN"])("an acceptance moved to %s", acceptance => {
    db.prepare(`UPDATE conversation_participants SET acceptance_status = ?`).run(acceptance);
    expect(links()).toEqual(EVERY);
  });

  test("a participant row deleted outright", () => {
    db.exec(`DELETE FROM conversation_participants`);
    expect(links()).toEqual(EVERY);
  });

  test("a group that ends: tombstoned, every member stamped, and its links left like its other key rows", () => {
    db.exec(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES ('g-1', 'GROUP', 'ACTIVE', 'owner', 't', 't')`,
    );
    db.exec(
      `UPDATE conversations SET status = 'DELETED', deleted_at = 't2', slug = NULL WHERE conversation_id = 'g-1'`,
    );
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE conversation_id = 'g-1'`);
    expect(links()).toEqual(EVERY);
  });
});
