/**
 * archivekey.links' read and its gate, EXECUTED.
 *
 * The two statements serverless/archivekey-links runs — written to
 * tests/vectors/archivekey-links-ops.json by its vectors_test.go, which fails when the
 * code stops producing them — run against a real SQLite with db/schema.server.sql.
 *
 * What it holds: the read serves the links of ONE conversation that are sealed under
 * the keys asked for — never another conversation's, never a link the key asked is
 * only the older side of — every member's row for a pair, in the order they were
 * filed, each with its place in that order and without the account that filed it,
 * only those after the place the caller names, and never more rows than its bound. A
 * caller that asks again from the last place it was served reads every link exactly
 * once. And the gate before the read lets through a current, accepted member of that
 * conversation and nobody else.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [READ, GATE] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "archivekey-links-ops.json"), "utf8"),
) as { name: string; sql: string; args: unknown[] }[];
/** The keys the vector asks about, in the conversation it names: the newest, then the one before. */
const [KEY_C, KEY_B] = JSON.parse(String(READ.args[1])) as string[];
const KEY_A = "key-a";
const BOUND = Number(READ.args[3]);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

/** Files a link; its seq is the next in the table. */
const link = (key: string, prev: string, user: string, g = "g-1") =>
  Number(
    db
      .prepare(
        `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(g, key, prev, user, `sealed-${g}-${prev}-${user}`).lastInsertRowid,
  );
interface Served {
  seq: number;
  key_id: string;
  prev_key_id: string;
  sealed: string;
}
const served = (
  conversation = READ.args[0] as string,
  keys: string[] = [KEY_C, KEY_B],
  after = 0,
  bound = BOUND,
) =>
  db.prepare(READ.sql).all(conversation, JSON.stringify(keys), after, bound) as unknown as Served[];
const sealedServed = (...args: Parameters<typeof served>) => served(...args).map(r => r.sealed);

function member(u: string, g: string, acceptance: string | null = "ACCEPTED") {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', ?)`,
  ).run(`${g}:${u}`, g, u, acceptance);
}
const admitted = (conversation = GATE.args[0], user = GATE.args[1]) =>
  db.prepare(GATE.sql).all(conversation as string, user as string).length === 1;

test("the vector asks about two keys of g-1 from the start, one row past the 400 an answer holds", () => {
  // A vector that stopped naming them would pass every case below on an empty list.
  expect(READ.name).toBe("the links");
  expect(READ.args[0]).toBe("g-1");
  expect(KEY_C).toHaveLength(44);
  expect(KEY_B).toHaveLength(44);
  expect(KEY_C).not.toBe(KEY_B);
  expect(READ.args[2]).toBe(0);
  expect(BOUND).toBe(401);
  expect(GATE.args).toEqual(["g-1", "me"]);
});

describe("the links sealed under the keys asked, in one conversation", () => {
  test("a link is served as four fields: its place, the newer key, the older, the sealed bytes", () => {
    const seq = link(KEY_C, KEY_B, "a");
    // MUTATION: the writer selected — every member reads which member's device filed each link.
    expect(served()).toEqual([
      { seq, key_id: KEY_C, prev_key_id: KEY_B, sealed: "sealed-g-1-" + KEY_B + "-a" },
    ]);
  });

  test("only links sealed under a key asked for: not one the key asked is merely inside", () => {
    link(KEY_C, KEY_B, "a");
    link(KEY_B, KEY_A, "a");
    link("key-d", KEY_C, "a");

    // MUTATION: the key list dropped — one call reads every link of the conversation whatever it asked.
    expect(served("g-1", [KEY_C])).toHaveLength(1);
    expect(served("g-1", [KEY_C])[0].prev_key_id).toBe(KEY_B);
    // MUTATION: the older key matched too — a member that holds only an old key is handed the link that leads from a newer one.
    expect(served("g-1", [KEY_A])).toEqual([]);
    expect(served("g-1", [KEY_B]).map(r => r.prev_key_id)).toEqual([KEY_A]);
    expect(served("g-1", [])).toEqual([]);
  });

  test("another conversation's links under the same keys are not served, nor this one's for the other", () => {
    link(KEY_C, KEY_B, "a", "g-1");
    link(KEY_C, KEY_B, "a", "g-2");
    link(KEY_B, KEY_A, "b", "g-2");

    // MUTATION: the conversation left out of the WHERE — a member of one group reads the links of every other.
    expect(sealedServed("g-1")).toEqual(["sealed-g-1-" + KEY_B + "-a"]);
    expect(sealedServed("g-2")).toHaveLength(2);
    expect(sealedServed("g-3")).toEqual([]);
  });

  test("every member's row for a pair is served, in the order the rows were filed", () => {
    const filed = [
      link(KEY_C, KEY_B, "b"),
      link(KEY_C, KEY_A, "z"),
      link(KEY_B, KEY_A, "c"),
      link(KEY_C, KEY_B, "a"),
    ];

    const got = served();
    // MUTATION: one row per pair — a pair whose first row does not open is lost though a second member filed it.
    expect(got).toHaveLength(4);
    // MUTATION: ordered by the keys — a page's last seq is not its highest, and the next page skips what lies between.
    expect(got.map(r => r.seq)).toEqual(filed);
    expect(filed).toEqual([...filed].sort((x, y) => x - y));
  });

  test("a link whose writer is gone (an empty writer) is served like any other", () => {
    link(KEY_C, KEY_B, "");
    expect(sealedServed()).toEqual(["sealed-g-1-" + KEY_B + "-"]);
  });

  test("a link stays served after its writer left the conversation", () => {
    member("a", "g-1");
    link(KEY_C, KEY_B, "a");
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'a'`);
    // MUTATION: a join to the writer's membership — the history a removed member linked goes dark for everyone.
    expect(sealedServed()).toHaveLength(1);
  });
});

describe("the bound and the caller's place", () => {
  /** Reads page after page as the function does: the bound's rows less one, then on from the last served. */
  function walk(keys: string[], bound: number) {
    const pages: Served[][] = [];
    let after = 0;
    for (;;) {
      const got = served("g-1", keys, after, bound);
      const page = got.slice(0, bound - 1);
      pages.push(page);
      if (pages.length > 10) throw new Error("the pager never ends");
      if (got.length < bound) return pages;
      after = page[page.length - 1].seq;
    }
  }

  test("the statement never returns more rows than it is bound to, the first ones filed", () => {
    const filed: number[] = [];
    for (let i = 0; i < 450; i++) filed.push(link(KEY_C, `prev-${i}`, "a"));

    const got = served();

    // MUTATION: no LIMIT — one answer grows with every link a conversation ever held.
    expect(got).toHaveLength(401);
    expect(got.map(r => r.seq)).toEqual(filed.slice(0, 401));
    expect(served("g-1", [KEY_C], 0, 3)).toHaveLength(3);
  });

  test("only the links filed after the place named are served", () => {
    const first = link(KEY_C, KEY_B, "a");
    const second = link(KEY_C, KEY_A, "a");

    // MUTATION: the place not asked — every page is the first, and a pager never ends.
    expect(served("g-1", [KEY_C], first).map(r => r.seq)).toEqual([second]);
    // MUTATION: `>=` for `>` — the last link of each page is served again on the next, for ever when it is alone.
    expect(served("g-1", [KEY_C], second)).toEqual([]);
    expect(served("g-1", [KEY_C], 0).map(r => r.seq)).toEqual([first, second]);
  });

  test("a caller that pages reads every link once, however many one key holds", () => {
    // 1000 members' rows for ONE pair, another conversation's and another key's rows between them.
    const mine: number[] = [];
    for (let i = 0; i < 1000; i++) {
      mine.push(link(KEY_C, KEY_B, `member-${i}`));
      if (i % 7 === 0) link(KEY_C, KEY_B, `member-${i}`, "g-2");
      if (i % 11 === 0) link("key-other", KEY_B, `member-${i}`);
    }

    const pages = walk([KEY_C], BOUND);

    // MUTATION: no cursor — the rows past the first 400 under one key are never served to anyone.
    expect(pages.map(p => p.length)).toEqual([400, 400, 200]);
    expect(pages.flat().map(r => r.seq)).toEqual(mine);
  });

  test("a link filed while a caller is between two pages is on a later page", () => {
    for (let i = 0; i < 5; i++) link(KEY_C, `prev-${i}`, "a");
    const first = served("g-1", [KEY_C], 0, 4).slice(0, 3);

    const late = link(KEY_C, "prev-late", "b");

    const rest = served("g-1", [KEY_C], first[2].seq, 4);
    // A new row takes a seq above every row that stands, so it is never behind a place already passed.
    expect(rest.map(r => r.prev_key_id)).toEqual(["prev-3", "prev-4", "prev-late"]);
    expect(late).toBeGreaterThan(first[2].seq);
  });

  test("a link sealed again keeps its place: it is not served a second time to a caller past it", () => {
    const seq = link(KEY_C, KEY_B, "a");
    link(KEY_C, KEY_A, "a");

    db.prepare(
      `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
       VALUES ('g-1', ?, ?, 'a', 'again')
       ON CONFLICT(conversation_id, key_id, prev_key_id, user_id) DO UPDATE SET sealed = excluded.sealed`,
    ).run(KEY_C, KEY_B);

    expect(served("g-1", [KEY_C]).map(r => [r.seq, r.sealed])[0]).toEqual([seq, "again"]);
    expect(served("g-1", [KEY_C], seq)).toHaveLength(1);
  });
});

describe("the gate: a current, accepted member of the conversation asked about", () => {
  test("a member is let through", () => {
    member("me", "g-1");
    expect(admitted()).toBe(true);
  });

  test("an acceptance left NULL is an accepted member's", () => {
    member("me", "g-1", null);
    expect(admitted()).toBe(true);
  });

  test("a room keeps a row per member: its member is let through for the room's id", () => {
    member("me", "room-conversation");
    expect(admitted("room-conversation")).toBe(true);
    // And only for the room it has a row in.
    expect(admitted("g-1")).toBe(false);
  });

  test("a stranger is not", () => {
    member("someone", "g-1");
    // MUTATION: the account left out of the gate — any member's row admits anyone.
    expect(admitted()).toBe(false);
  });

  test("a member who left is not", () => {
    member("me", "g-1");
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'me'`);
    // MUTATION: `left_at IS NULL` dropped — a removed member keeps reading the links filed after it left.
    expect(admitted()).toBe(false);
  });

  test.each(["PENDING", "DECLINED"])("a %s request or invitation is not", acceptance => {
    member("me", "g-1", acceptance);
    // MUTATION: the acceptance not asked — a stranger who asked to join reads how often the group replaced its key.
    expect(admitted()).toBe(false);
  });

  test("a member of another conversation is not", () => {
    member("me", "g-2");
    // MUTATION: the conversation left out of the gate.
    expect(admitted()).toBe(false);
  });
});
