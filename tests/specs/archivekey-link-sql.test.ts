/**
 * archivekey.link's commit, EXECUTED.
 *
 * The exact statements serverless/archivekey-link commits — written to
 * tests/vectors/archivekey-link-ops.json by its vectors_test.go, which fails when the
 * code stops producing them — run against a real SQLite with db/schema.server.sql.
 * The Go tests script the read that comes BEFORE the commit; here each vector meets
 * rows that read never saw, so what is held is the commit's own guard, the last word
 * on every write:
 *
 *  - a link is stored only for a current, accepted member of the conversation, a
 *    group or one of its rooms, and only while the conversation stands;
 *  - anyone else is refused not_a_participant, and a refused write changes nothing;
 *  - a member holds at most 2048 rows in a conversation: a write that would pass it
 *    is refused link_budget whole, a pair already held counts once, and the
 *    membership is named before the budget;
 *  - a member keeps at most 8 rows under one newer key: a pair past that is not
 *    kept, the write still lands, and a pair already held is sealed again;
 *  - a link sealed again replaces the writer's OWN row for the pair;
 *  - another member's row for the same pair stands beside it, and neither member's
 *    write reaches the other's row;
 *  - nothing is announced to anyone.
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
      readFileSync(join(ROOT, "tests", "vectors", "archivekey-link-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);
const FIRST = "one link, key B under key C";
const SECOND = "the same pair sealed again, and key A under key B";

interface Link {
  conversation_id: string;
  key_id: string;
  prev_key_id: string;
  user_id: string;
  sealed: string;
}
/** The links a vector stores, as its upserts bind them. */
function linksOf(name: string): Link[] {
  return VECTORS[name]
    .filter(op => op.sql.startsWith("INSERT INTO archive_key_links"))
    .map(op => {
      const [conversation_id, key_id, prev_key_id, user_id, sealed] = op.args as string[];
      return { conversation_id, key_id, prev_key_id, user_id, sealed };
    });
}
/** Key B under key C, as first sealed. */
const [CB] = linksOf(FIRST);
/** The same pair sealed again, and key A under key B. */
const [CB_AGAIN, BA] = linksOf(SECOND);
/** The rows' own order, `ORDER BY key_id, prev_key_id, user_id`: bytes, as SQLite compares. */
const byKey = (a: Link, b: Link) => {
  const x = `${a.key_id}\u0000${a.prev_key_id}\u0000${a.user_id}`;
  const y = `${b.key_id}\u0000${b.prev_key_id}\u0000${b.user_id}`;
  return x < y ? -1 : x > y ? 1 : 0;
};

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  conversation("g-1");
  member("user-1", "g-1");
  member("other", "g-1");
});
afterEach(() => db.close());

function conversation(id: string, type = "GROUP") {
  db.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
     VALUES (?, ?, 'ACTIVE', 'owner', 't', 't')`,
  ).run(id, type);
}
function member(u: string, g: string, acceptance: string | null = "ACCEPTED") {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', ?)`,
  ).run(`${g}:${u}`, g, u, acceptance);
}
/** A row as another write left it. */
const stands = (l: Link, over: Partial<Link> = {}) => {
  const row = { ...l, ...over };
  db.prepare(
    `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(row.conversation_id, row.key_id, row.prev_key_id, row.user_id, row.sealed);
  return row;
};

type Rows = Record<string, unknown>[];
/**
 * Runs a vector's statements as one commit. `as` runs the same statements for
 * another account: every argument naming user-1 names it instead, and the write's
 * record gets a key of its own.
 */
function committed(name: string, as = "user-1") {
  const reads: Rows[] = [];
  const recordKey = String(VECTORS[name][0].args?.[0]);
  const bind = (a: unknown) =>
    as === "user-1" ? a : a === "user-1" ? as : a === recordKey ? `${recordKey}:${as}` : a;
  db.exec("BEGIN");
  for (const [i, op] of VECTORS[name].entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []).map(bind) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`statement ${i} failed: ${String(e)}`);
    }
  }
  db.exec("COMMIT");
  const record = reads[reads.length - 1][0];
  return {
    applied: record.applied,
    seq: record.server_seq,
    answer: JSON.parse(String(record.answer)) as Record<string, any>,
  };
}
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const rows = () =>
  all(
    `SELECT conversation_id, key_id, prev_key_id, user_id, sealed
       FROM archive_key_links ORDER BY key_id, prev_key_id, user_id`,
  );
const NOT_A_PARTICIPANT = {
  result: null,
  error: {
    code: "AUTH_FORBIDDEN",
    message: "not_a_participant",
    retryable: false,
    details: { reason: "not_a_participant" },
  },
};

test("the vectors are the caller's links of g-1: one pair, then that pair again and a second", () => {
  // A vector that stopped holding them would pass the cases below on nothing.
  expect(CB).toMatchObject({ conversation_id: "g-1", user_id: "user-1" });
  expect([CB_AGAIN.key_id, CB_AGAIN.prev_key_id]).toEqual([CB.key_id, CB.prev_key_id]);
  expect(CB_AGAIN.sealed).not.toBe(CB.sealed);
  expect(BA.key_id).toBe(CB.prev_key_id);
  for (const l of [CB, CB_AGAIN, BA]) {
    expect(l.sealed).toHaveLength(652);
    expect(l.key_id).toHaveLength(44);
    expect(l.prev_key_id).toHaveLength(44);
  }
});

describe("a link is stored for a member, and nobody is told", () => {
  test("it lands as sent, answers how many with no seq, and writes no event and nothing owed", () => {
    const r = committed(FIRST);

    expect(r.applied).toBe(1);
    // MUTATION: a home topic for the write — the answer carries a seq and the commit an event every member's device can time.
    expect(r.answer).toEqual({ result: { stored: 1 } });
    expect(r.seq).toBeNull();
    expect(rows()).toEqual([CB]);
    expect(all(`SELECT 1 FROM events`)).toEqual([]);
    expect(all(`SELECT 1 FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT 1 FROM event_seq`)).toEqual([]);
  });

  test("the write's record keeps neither the sealed bytes nor a key id", () => {
    committed(SECOND);
    const record = JSON.stringify(all(`SELECT * FROM idempotency_log`));
    // MUTATION: the request digested or answered whole — the record outlives the rows it wrote.
    for (const l of [CB_AGAIN, BA]) {
      expect(record).not.toContain(l.sealed);
      expect(record).not.toContain(l.key_id);
      expect(record).not.toContain(l.prev_key_id);
    }
  });

  test("an acceptance left NULL is an accepted member's", () => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    member("user-1", "g-1", null);
    expect(committed(FIRST).applied).toBe(1);
  });

  test("a room is a conversation like any other: its member files its links", () => {
    db.exec(`DELETE FROM conversations`);
    conversation("g-1", "CHANNEL");
    db.exec(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES ('room-1', 'g-1', 'parent', 'General', 'owner', 't')`,
    );

    // MUTATION: the guard asking for a GROUP, or for no room — a room's older keys are never linked.
    expect(committed(FIRST).answer).toEqual({ result: { stored: 1 } });
    expect(rows()).toEqual([CB]);
  });
});

describe("only a current, accepted member of a conversation that stands", () => {
  test("someone with no row in the conversation is refused not_a_participant and stores nothing", () => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);

    const r = committed(FIRST);

    // MUTATION: the membership left out of the guard — any account files rows in any group it can name.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(NOT_A_PARTICIPANT);
    expect(rows()).toEqual([]);
  });

  test("a member of another conversation is not a member of this one", () => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    conversation("g-2");
    member("user-1", "g-2");
    // MUTATION: the membership read by account alone.
    expect(committed(FIRST).answer).toEqual(NOT_A_PARTICIPANT);
    expect(rows()).toEqual([]);
  });

  test("a member who left between the function's read and its commit is refused, and its earlier link stays as it was", () => {
    const mine = stands(CB);
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);

    // MUTATION: `left_at IS NULL` dropped — a removed member keeps writing into the group.
    expect(committed(SECOND).answer).toEqual(NOT_A_PARTICIPANT);
    // MUTATION: an upsert without the write's applied condition — the refused write lands all the same.
    expect(rows()).toEqual([mine]);
  });

  test.each(["PENDING", "DECLINED"])("a %s request or invitation is not a member", acceptance => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    member("user-1", "g-1", acceptance);
    // MUTATION: the acceptance not asked — a stranger who asked to join a public group writes into it.
    expect(committed(FIRST).answer).toEqual(NOT_A_PARTICIPANT);
    expect(rows()).toEqual([]);
  });

  test("a conversation that was deleted takes no link, even from a row still standing in it", () => {
    conversation("g-2");
    db.exec(
      `UPDATE conversations SET status = 'DELETED', deleted_at = 't2' WHERE conversation_id = 'g-1'`,
    );

    const r = committed(FIRST);

    // MUTATION: the conversation not asked — a group that ended keeps growing.
    // MUTATION: the conversation's state read without its id — any group that stands keeps a deleted one open.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(NOT_A_PARTICIPANT);
    expect(rows()).toEqual([]);
  });

  test("a conversation the server does not hold takes no link", () => {
    db.exec(`DELETE FROM conversations`);
    expect(committed(FIRST).answer).toEqual(NOT_A_PARTICIPANT);
    expect(rows()).toEqual([]);
  });

  test("another conversation deleted does not close this one", () => {
    conversation("g-2");
    db.exec(`UPDATE conversations SET deleted_at = 't2' WHERE conversation_id = 'g-2'`);
    expect(committed(FIRST).applied).toBe(1);
  });
});

describe("each member's own row for a pair", () => {
  test("a pair sealed again replaces the writer's row, and a new pair is added beside it", () => {
    committed(FIRST);

    const r = committed(SECOND);

    // MUTATION: a plain insert — the second sealing fails on the key, and the whole commit with it.
    expect(r.answer).toEqual({ result: { stored: 2 } });
    expect(rows()).toEqual([BA, CB_AGAIN].sort(byKey));
  });

  test("another member's row for the same pair stands beside mine, untouched", () => {
    const theirs = stands(CB, { user_id: "other", sealed: "theirs" });

    committed(FIRST);

    // MUTATION: the row keyed by the pair alone — the first member to file a pair holds it, with bytes nobody may be able to open.
    expect(rows()).toEqual([theirs, CB].sort(byKey));
  });

  test("another member running the same write stores its own rows and leaves mine as they were", () => {
    committed(FIRST);

    const r = committed(SECOND, "other");

    expect(r.answer).toEqual({ result: { stored: 2 } });
    // MUTATION: the conflict target without the account — the other member's sealing of the pair replaces mine.
    expect(rows()).toEqual(
      [CB, { ...CB_AGAIN, user_id: "other" }, { ...BA, user_id: "other" }].sort(byKey),
    );
  });

  test("the same pair in another conversation is another row, and is not touched", () => {
    const far = stands(CB, { conversation_id: "g-2", sealed: "far" });

    committed(SECOND);

    // MUTATION: the conversation left out of the row's key.
    expect(all(`SELECT sealed FROM archive_key_links WHERE conversation_id = 'g-2'`)).toEqual([
      { sealed: far.sealed },
    ]);
    expect(rows()).toHaveLength(3);
  });
});

describe("a member's rows in one conversation are bounded", () => {
  const MAX = 2048;
  const OVER_BUDGET = {
    result: null,
    error: {
      code: "RATE_LIMITED",
      message: "link_budget",
      retryable: false,
      details: { reason: "link_budget", max: MAX },
    },
  };
  /** `n` rows for made-up pairs, as a member filling the table would leave them. */
  function fill(n: number, user = "user-1", g = "g-1") {
    const put = db.prepare(
      `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
       VALUES (?, ?, ?, ?, 'x')`,
    );
    db.exec("BEGIN");
    for (let i = 0; i < n; i++) put.run(g, `made-up-${i}`, `older-${i}`, user);
    db.exec("COMMIT");
  }
  const held = (user = "user-1", g = "g-1") =>
    Number(
      all(
        `SELECT COUNT(*) AS n FROM archive_key_links WHERE conversation_id = ? AND user_id = ?`,
        g,
        user,
      )[0].n,
    );
  const sealedOf = (l: Link) =>
    all(
      `SELECT sealed FROM archive_key_links WHERE conversation_id = ? AND key_id = ? AND prev_key_id = ? AND user_id = ?`,
      l.conversation_id,
      l.key_id,
      l.prev_key_id,
      l.user_id,
    ).map(r => r.sealed);

  test("the row that brings the member to the bound is stored", () => {
    fill(MAX - 1);

    expect(committed(FIRST).answer).toEqual({ result: { stored: 1 } });
    expect(held()).toBe(MAX);
  });

  test("one over the bound is refused link_budget, with the bound, and stores nothing", () => {
    fill(MAX);

    const r = committed(FIRST);

    // MUTATION: the budget left out of the guard — one member files rows for made-up key ids until the table is full.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(OVER_BUDGET);
    expect(held()).toBe(MAX);
    expect(sealedOf(CB)).toEqual([]);
  });

  test("a pair the member already holds does not count: at the bound it is sealed again in place", () => {
    fill(MAX - 1);
    stands(CB);
    expect(held()).toBe(MAX);

    const r = committed(FIRST);

    // MUTATION: every pair of the request counted as new — a member at its bound can never reseal a link it holds.
    expect(r.answer).toEqual({ result: { stored: 1 } });
    expect(held()).toBe(MAX);
  });

  test("of two pairs, the one held is free and the new one is counted", () => {
    // Held: the pair C→B. SECOND seals it again and adds B→A.
    fill(MAX - 2);
    stands(CB);
    expect(committed(SECOND).answer).toEqual({ result: { stored: 2 } });
    expect(held()).toBe(MAX);
    expect(sealedOf(CB)).toEqual([CB_AGAIN.sealed]);
  });

  test("a write that would pass the bound is refused whole: not even its held pair is sealed again", () => {
    fill(MAX - 1);
    stands(CB);

    const r = committed(SECOND);

    expect(r.answer).toEqual(OVER_BUDGET);
    // The guard judges the whole request once: half of it never lands.
    expect(sealedOf(CB)).toEqual([CB.sealed]);
    expect(sealedOf(BA)).toEqual([]);
    expect(held()).toBe(MAX);
  });

  test("two new pairs with room for one are both refused", () => {
    fill(MAX - 1);
    expect(committed(SECOND).answer).toEqual(OVER_BUDGET);
    expect(held()).toBe(MAX - 1);
  });

  test("another member's rows, the caller's rows elsewhere, and rows of writers that are gone do not count", () => {
    fill(MAX, "other");
    fill(MAX, "user-1", "g-2");
    fill(MAX, "");

    // MUTATION: the count by conversation alone — one member's rows close the group to every other member.
    // MUTATION: the count by account alone — a member of many groups is refused in a group it filed nothing in.
    expect(committed(FIRST).answer).toEqual({ result: { stored: 1 } });
  });

  test("the same pair held by ANOTHER member is not the caller's: it counts as new", () => {
    fill(MAX);
    stands(CB, { user_id: "other" });
    // MUTATION: a held pair looked up without the account — a pair anyone filed is free for everyone, past the bound.
    expect(committed(FIRST).answer).toEqual(OVER_BUDGET);
  });

  test("the membership is named before the budget", () => {
    fill(MAX);
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);
    // MUTATION: the budget named first — someone who is not a member learns how many rows an account holds there.
    expect(committed(FIRST).answer).toEqual(NOT_A_PARTICIPANT);
  });

  test("and so is a conversation that ended", () => {
    fill(MAX);
    db.exec(`UPDATE conversations SET deleted_at = 't2' WHERE conversation_id = 'g-1'`);
    expect(committed(FIRST).answer).toEqual(NOT_A_PARTICIPANT);
  });
});

describe("a member's rows under one newer key are bounded, pair by pair", () => {
  // A reader is served the rows of the keys it asks for in filing order, 8000 at
  // most; without this bound four members' junk under one key fills that window
  // ahead of the real link.
  const PER_KEY = 8;
  /** `n` rows of `user` under the newer key `key`, each to an older made-up key. */
  function under(key: string, n: number, user = "user-1") {
    const put = db.prepare(
      `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
       VALUES ('g-1', ?, ?, ?, 'x')`,
    );
    for (let i = 0; i < n; i++) put.run(key, `older-${key}-${i}`, user);
  }
  const heldUnder = (key: string, user = "user-1") =>
    Number(
      all(
        `SELECT COUNT(*) AS n FROM archive_key_links WHERE key_id = ? AND user_id = ?`,
        key,
        user,
      )[0].n,
    );

  test("a pair past the bound is not kept, and the write still succeeds", () => {
    under(CB.key_id, PER_KEY);

    const r = committed(FIRST);

    // MUTATION: the count taken per conversation instead of per key — the ninth pair is stored.
    expect(r.applied).toBe(1);
    expect(r.answer).toEqual({ result: { stored: 0 } });
    expect(heldUnder(CB.key_id)).toBe(PER_KEY);
    expect(rows().some(x => x.prev_key_id === CB.prev_key_id)).toBe(false);
  });

  test("the pair that reaches the bound is kept", () => {
    under(CB.key_id, PER_KEY - 1);

    expect(committed(FIRST).answer).toEqual({ result: { stored: 1 } });
    expect(heldUnder(CB.key_id)).toBe(PER_KEY);
  });

  test("a pair already held is sealed again in place at the bound", () => {
    under(CB.key_id, PER_KEY - 1);
    stands(CB);

    // MUTATION: the "already held" exemption dropped — a retry of a held pair is lost at the bound.
    expect(committed(SECOND).answer).toEqual({ result: { stored: 2 } });
    expect(
      all(`SELECT sealed FROM archive_key_links WHERE prev_key_id = ?`, CB.prev_key_id),
    ).toEqual([{ sealed: CB_AGAIN.sealed }]);
  });

  test("a full key of the same member leaves its other keys alone", () => {
    under("another-newer-key", PER_KEY);

    expect(committed(FIRST).answer).toEqual({ result: { stored: 1 } });
  });

  test("another member's rows under the same key leave this member's pair alone", () => {
    under(CB.key_id, PER_KEY, "other");

    // MUTATION: the count taken across accounts — an honest member is blocked by others' rows.
    expect(committed(FIRST).answer).toEqual({ result: { stored: 1 } });
    expect(heldUnder(CB.key_id)).toBe(1);
  });
});

describe("the table itself", () => {
  test("a key linked to itself is no link", () => {
    // MUTATION: the CHECK dropped — a row that leads nowhere is stored and walked for ever.
    expect(() => stands(CB, { prev_key_id: CB.key_id })).toThrow(/CHECK/);
  });

  test("it has no clock and no device column: the order filed, and nothing about when", () => {
    const columns = all(`PRAGMA table_info(archive_key_links)`).map(c => c.name);
    // MUTATION: a created_at added — the table records when each member's device was online.
    expect(columns).toEqual([
      "seq",
      "conversation_id",
      "key_id",
      "prev_key_id",
      "user_id",
      "sealed",
    ]);
  });

  test("a link sealed again keeps the place it was filed at", () => {
    committed(FIRST);
    const before = all(`SELECT seq FROM archive_key_links`);

    committed(SECOND);

    // MUTATION: the upsert giving the row a new seq — a resealed link moves and is served again to every reader past it.
    expect(all(`SELECT seq FROM archive_key_links WHERE prev_key_id = ?`, CB.prev_key_id)).toEqual(
      before,
    );
  });
});
