/**
 * The group log's statements on a real SQLite holding the server schema
 * (serverless/oramahost/glogsql.go, glogindex.go, glogprune.go).
 *
 * The Go tests script the host's answers, so they hold WHICH statements a call
 * commits and with what, never what the statements DO. This runs the exact
 * statements — read from tests/vectors/glog-ops.json, which
 * `TestGlog_opsVector` writes from the Go constants — with the arguments the Go
 * code binds, and holds what they leave: the CAS on the head, the commit mark
 * that keeps a lost commit from writing anything, the rekey's set and slot
 * moves, the final entry's sweep, the slot CAS, the box bound, the replay table
 * and its budget, the read pages, the kept entries and the prune (which deletes no log).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serverSchemaSql } from "../helpers/serverSchema";

const OPS: Record<string, string> = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(__dirname, "..", "vectors", "glog-ops.json"), "utf8")) as {
      name: string;
      sql: string;
    }[]
  ).map(o => [o.name, o.sql]),
);

type Arg = string | number | null;

function fresh() {
  const db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  const run = (name: string, ...args: Arg[]): number => {
    const sql = OPS[name];
    if (!sql) throw new Error(`no statement ${name}`);
    return Number(db.prepare(sql).run(...args).changes);
  };
  const all = (name: string, ...args: Arg[]) => {
    const sql = OPS[name];
    if (!sql) throw new Error(`no statement ${name}`);
    return db.prepare(sql).all(...args) as Record<string, unknown>[];
  };
  const q = (sql: string, ...args: Arg[]) =>
    db.prepare(sql).all(...args) as Record<string, unknown>[];
  const scalar = (sql: string, ...args: Arg[]) =>
    Object.values(q(sql, ...args)[0] ?? { n: null })[0];
  return { sqlite: db, run, all, q, scalar };
}

const LOG = "07".repeat(32);
const DAY = 20772;
const hex = (b: number) => b.toString(16).padStart(2, "0").repeat(32);
const list = (xs: string[]) => JSON.stringify(xs);

/** A log created as group-log-create commits it: row, entry 0, the set, the spend, the root count. */
function created(t: ReturnType<typeof fresh>, tokens = [hex(1), hex(2)]) {
  const mark = "m0";
  expect(
    t.run("create", LOG, "Z2Vu", "e0", hex(0xa0), hex(0xb0), "e0", mark, DAY, DAY, list(["w0"])),
  ).toBe(1);
  t.run(
    "entry_insert",
    LOG,
    0,
    "Yw==",
    "cw==",
    null,
    hex(0),
    "e0",
    "sh",
    "rh",
    hex(1),
    "sig",
    "rcpt",
    4096,
    300,
    0,
    1,
    1,
    1,
    // Genesis sets the owner key: an owner change (0242).
    1,
    DAY,
    LOG,
    mark,
  );
  t.run("tokens_insert", LOG, 0, list(tokens), LOG, mark);
  t.run("spend", DAY, list(["w0"]), LOG, mark);
  t.run("count_landed", LOG, "root_day", DAY, LOG, mark);
}

/** glogAppendHeadSQL's args for a plain entry at (rev, hash) from the head (prevRev, prevHash). */
function head(o: {
  rev: number;
  hash: string;
  prevRev: number;
  prevHash: string;
  mark: string;
  setGen?: number;
  state?: string;
  finalDay?: number | null;
  token?: string | null;
  spend?: string[];
  root?: boolean;
  admin?: boolean;
  full?: boolean;
}): Arg[] {
  return [
    o.rev,
    o.hash,
    o.setGen ?? 0,
    hex(0xb0),
    0,
    hex(0xa0),
    0,
    o.state ?? "live",
    o.finalDay ?? null,
    o.mark,
    DAY,
    LOG,
    o.prevRev,
    o.prevHash,
    o.token === null ? 0 : 1,
    LOG,
    o.token ?? hex(1),
    list(o.spend ?? []),
    o.root ? 1 : 0,
    LOG,
    DAY,
    20,
    o.admin ? 1 : 0,
    LOG,
    DAY,
    64,
    o.full ? 1 : 0,
    LOG,
    DAY,
    4,
  ];
}

function entry(
  t: ReturnType<typeof fresh>,
  rev: number,
  hash: string,
  mark: string,
  flags: Partial<Record<"rekey" | "root" | "keychain" | "owner", number>> = {},
  size = 4096,
  atDay = DAY,
) {
  return t.run(
    "entry_insert",
    LOG,
    rev,
    "Yw==",
    "cw==",
    null,
    "p",
    hash,
    "sh",
    "rh",
    hex(1),
    "sig",
    "r",
    size,
    100,
    0,
    flags.rekey ?? 0,
    flags.root ?? 0,
    flags.keychain ?? 0,
    flags.owner ?? 0,
    atDay,
    LOG,
    mark,
  );
}

describe("group-log-create and -append on a real schema", () => {
  it("creates once: a second create of the id inserts nothing", () => {
    const t = fresh();
    created(t);
    expect(
      t.run("create", LOG, "Z2Vu", "e0", hex(0xa0), hex(0xb0), "e0", "m1", DAY, DAY, list(["w9"])),
    ).toBe(0);
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_tokens WHERE log_id = ?`, LOG)).toBe(2);
    expect(
      t.scalar(`SELECT n FROM group_log_counters WHERE log_id = ? AND kind = 'root_day'`, LOG),
    ).toBe(1);
  });

  it("moves the head only from where it stands, and a lost commit writes nothing", () => {
    const t = fresh();
    created(t);
    // MUTATION: the CAS dropped — the second append at rev 1 lands over the first.
    expect(
      t.run(
        "append_head",
        ...head({ rev: 1, hash: "e1", prevRev: 0, prevHash: "e0", mark: "a", spend: ["w1"] }),
      ),
    ).toBe(1);
    expect(entry(t, 1, "e1", "a")).toBe(1);
    expect(t.run("spend", DAY, list(["w1"]), LOG, "a")).toBe(1);
    // A racer that read the old head.
    expect(
      t.run(
        "append_head",
        ...head({ rev: 1, hash: "x1", prevRev: 0, prevHash: "e0", mark: "b", spend: ["w2"] }),
      ),
    ).toBe(0);
    // MUTATION: the mark guard dropped — the loser's entry and spend land anyway.
    expect(entry(t, 1, "x1", "b")).toBe(0);
    expect(t.run("spend", DAY, list(["w2"]), LOG, "b")).toBe(0);
    expect(
      t.q(`SELECT entry_hash FROM group_log_entries WHERE log_id = ? AND rev = 1`, LOG),
    ).toEqual([{ entry_hash: "e1" }]);
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_spent WHERE token_hash = 'w2'`)).toBe(0);
  });

  it("refuses at the head a spent token, a token out of the set, the day's 20th root, the day's 64th admin rekey", () => {
    const t = fresh();
    created(t);
    expect(
      t.run(
        "append_head",
        ...head({ rev: 1, hash: "e1", prevRev: 0, prevHash: "e0", mark: "a", spend: ["w0"] }),
      ),
    ).toBe(0);
    expect(
      t.run(
        "append_head",
        ...head({ rev: 1, hash: "e1", prevRev: 0, prevHash: "e0", mark: "a", token: hex(9) }),
      ),
    ).toBe(0);
    // An owner append asks no token.
    expect(
      t.run(
        "append_head",
        ...head({ rev: 1, hash: "e1", prevRev: 0, prevHash: "e0", mark: "o", token: null }),
      ),
    ).toBe(1);
    t.sqlite.exec(`UPDATE group_log_counters SET n = 20 WHERE kind = 'root_day'`);
    expect(
      t.run(
        "append_head",
        ...head({ rev: 2, hash: "e2", prevRev: 1, prevHash: "e1", mark: "r", root: true }),
      ),
    ).toBe(0);
    t.sqlite.exec(`INSERT INTO group_log_counters VALUES ('${LOG}', 'admin_day', ${DAY}, 64)`);
    expect(
      t.run(
        "append_head",
        ...head({ rev: 2, hash: "e2", prevRev: 1, prevHash: "e1", mark: "d", admin: true }),
      ),
    ).toBe(0);
    expect(
      t.run("append_head", ...head({ rev: 2, hash: "e2", prevRev: 1, prevHash: "e1", mark: "p" })),
    ).toBe(1);
  });

  it("holds a log to four full checkpoints a day, counted where each lands", () => {
    const t = fresh();
    created(t);
    let prev = "e0";
    for (let rev = 1; rev <= 4; rev++) {
      const mark = `f${rev}`;
      expect(
        t.run(
          "append_head",
          ...head({ rev, hash: `e${rev}`, prevRev: rev - 1, prevHash: prev, mark, full: true }),
        ),
      ).toBe(1);
      expect(t.run("count_landed", LOG, "full_day", DAY, LOG, mark)).toBe(1);
      prev = `e${rev}`;
    }
    expect(t.all("day_counts", LOG, DAY, DAY, DAY)).toContainEqual({ kind: "full_day", n: 4 });
    // MUTATION: the full check left out of the head — a fifth lands past the bound.
    expect(
      t.run(
        "append_head",
        ...head({ rev: 5, hash: "e5", prevRev: 4, prevHash: prev, mark: "f5", full: true }),
      ),
    ).toBe(0);
    // A light rekey, an ordinary entry, are not held by it.
    expect(
      t.run("append_head", ...head({ rev: 5, hash: "e5", prevRev: 4, prevHash: prev, mark: "p5" })),
    ).toBe(1);
    // The day after, the count starts again; the counter's kind is the schema's (0235).
    expect(t.all("day_counts", LOG, DAY + 1, DAY + 1, DAY + 1)).toEqual([]);
    expect(() =>
      t.sqlite.exec(`INSERT INTO group_log_counters VALUES ('${LOG}', 'other_day', ${DAY}, 1)`),
    ).toThrow(/CHECK/);
  });

  it("a rekey replaces the set whole, moves the slots a generation, and ages the boxes", () => {
    const t = fresh();
    created(t);
    for (const [tok, gen] of [
      [hex(1), 0],
      [hex(2), 0],
    ] as const) {
      t.sqlite
        .prepare(`INSERT INTO group_log_slots VALUES (?, ?, ?, 'b', 1, 'h', 'r', ?)`)
        .run(LOG, tok, gen, DAY);
    }
    t.sqlite
      .prepare(`INSERT INTO group_log_slots_prev VALUES (?, ?, -1, 'old', 1, 'h', 'r', ?)`)
      .run(LOG, hex(5), DAY);
    t.sqlite
      .prepare(
        `INSERT INTO group_log_boxes VALUES (?, -1, 'bx-old', 'b', 1, ?), (?, 0, 'bx-cur', 'b', 1, ?)`,
      )
      .run(LOG, DAY, LOG, DAY);
    expect(
      t.run(
        "append_head",
        ...head({ rev: 1, hash: "e1", prevRev: 0, prevHash: "e0", mark: "k", setGen: 1 }),
      ),
    ).toBe(1);
    t.run("slots_prev_clear", LOG, LOG, "k");
    t.run("slots_to_prev", LOG, LOG, "k");
    t.run("slots_clear", LOG, LOG, "k");
    t.run("tokens_clear", LOG, LOG, "k");
    t.run("tokens_insert", LOG, 1, list([hex(3)]), LOG, "k");
    t.run("boxes_age", LOG, 0, LOG, "k");
    expect(t.q(`SELECT token_pub, set_gen FROM group_log_tokens WHERE log_id = ?`, LOG)).toEqual([
      { token_pub: hex(3), set_gen: 1 },
    ]);
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_slots WHERE log_id = ?`, LOG)).toBe(0);
    expect(
      t.q(`SELECT token_pub FROM group_log_slots_prev WHERE log_id = ? ORDER BY token_pub`, LOG),
    ).toEqual([{ token_pub: hex(1) }, { token_pub: hex(2) }]);
    expect(t.q(`SELECT box_id FROM group_log_boxes WHERE log_id = ?`, LOG)).toEqual([
      { box_id: "bx-cur" },
    ]);
    // ends_self drops only the appending token.
    t.run("token_drop", LOG, hex(3), LOG, "k");
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_tokens WHERE log_id = ?`, LOG)).toBe(0);
  });

  it("a final entry keeps itself, the owner-key chain's clears and the log's row, and nothing else", () => {
    const t = fresh();
    created(t);
    t.sqlite
      .prepare(`INSERT INTO group_log_slots VALUES (?, ?, 0, 'b', 1, 'h', 'r', ?)`)
      .run(LOG, hex(1), DAY);
    // rev 1 a plain entry, rev 2 an admin-key entry, rev 3 a transfer (an owner change), rev 4
    // a rekey; rev 5 the delete.
    entry(t, 1, "e1", "m0");
    entry(t, 2, "e2", "m0", { keychain: 1 });
    entry(t, 3, "e3", "m0", { keychain: 1, root: 1, owner: 1 });
    entry(t, 4, "e4", "m0", { rekey: 1 });
    t.sqlite.exec(`UPDATE group_logs SET tail_rev = 4, tail_hash = 'e4'`);
    expect(
      t.run(
        "append_head",
        ...head({
          rev: 5,
          hash: "e5",
          prevRev: 4,
          prevHash: "e4",
          mark: "f",
          state: "deleted",
          finalDay: DAY,
        }),
      ),
    ).toBe(1);
    entry(t, 5, "e5", "f");
    for (const s of ["final_tokens", "final_slots", "final_slots_prev", "final_boxes"])
      t.run(s, LOG, LOG, "f");
    // A lost commit's mark sweeps nothing.
    expect(t.run("final_entries", LOG, 5, LOG, "lost")).toBe(0);
    expect(t.run("final_strip_chain", LOG, 5, LOG, "lost")).toBe(0);
    t.run("final_entries", LOG, 5, LOG, "f");
    t.run("final_strip_chain", LOG, 5, LOG, "f");
    // MUTATION: the final sweeping every other entry (`is_owner_change = 0` dropped) — genesis
    // and the transfer go, and a member behind the transfer cannot verify the delete.
    expect(
      t.q(
        `SELECT rev, whole, sealed IS NULL AS stripped FROM group_log_entries WHERE log_id = ? ORDER BY rev`,
        LOG,
      ),
    ).toEqual([
      { rev: 0, whole: 0, stripped: 1 },
      { rev: 3, whole: 0, stripped: 1 },
      // MUTATION: the strip catching the final — its sealed half (a move's new log) is lost.
      { rev: 5, whole: 1, stripped: 0 },
    ]);
    expect(t.scalar(`SELECT state FROM group_logs WHERE log_id = ?`, LOG)).toBe("deleted");
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_tokens`)).toBe(0);
    // The final is the highest rev; the chain is the owner changes after genesis below it.
    expect(t.all("final_entry", LOG).map(r => r.rev)).toEqual([5]);
    expect(t.all("owner_chain", LOG, LOG, 65)).toEqual([
      {
        rev: 3,
        prev_hash: "p",
        entry_hash: "e3",
        clear: "Yw==",
        sealed_hash: "sh",
        removal_hash: "rh",
        receipt: "r",
        at_day: DAY,
      },
    ]);
    // A gone log takes no further append.
    expect(
      t.run(
        "append_head",
        ...head({ rev: 6, hash: "e6", prevRev: 5, prevHash: "e5", mark: "z", token: null }),
      ),
    ).toBe(0);
  });
});

describe("slots, boxes, reads", () => {
  it("a slot put is a CAS on its put count, and the mark keeps a lost put out", () => {
    const t = fresh();
    created(t);
    const headArgs = (expected: number, mark: string, spend: string[] = []): Arg[] => [
      mark,
      DAY,
      LOG,
      0,
      LOG,
      hex(1),
      LOG,
      hex(1),
      expected,
      list(spend),
    ];
    expect(t.run("slot_head", ...headArgs(0, "s1"))).toBe(1);
    expect(t.run("slot_put", LOG, hex(1), 0, "blob1", 1, "bh1", "sr1", DAY, LOG, "s1")).toBe(1);
    // MUTATION: the put-count guard dropped — two writers overwrite each other.
    expect(t.run("slot_head", ...headArgs(0, "s2"))).toBe(0);
    expect(t.run("slot_put", LOG, hex(1), 0, "blobX", 1, "bhX", "srX", DAY, LOG, "s2")).toBe(0);
    expect(t.run("slot_head", ...headArgs(1, "s3"))).toBe(1);
    t.run("slot_put", LOG, hex(1), 0, "blob2", 2, "bh2", "sr2", DAY, LOG, "s3");
    expect(t.all("slot", LOG, hex(1))).toEqual([
      { put_count: 2, blob_hash: "bh2", receipt: "sr2", set_gen: 0 },
    ]);
    // A token outside the set, a wrong generation.
    expect(t.run("slot_head", "s4", DAY, LOG, 0, LOG, hex(9), LOG, hex(9), 0, "[]")).toBe(0);
    expect(t.run("slot_head", "s5", DAY, LOG, 1, LOG, hex(1), LOG, hex(1), 2, "[]")).toBe(0);
    expect(t.all("slot_get", LOG, list(["bh2"]), LOG, list(["bh2"]))).toHaveLength(1);
  });

  it("boxes are bounded per generation and kept once by content", () => {
    const t = fresh();
    created(t);
    const put = (mark: string, id: string, cap: number) => {
      const landed = t.run("box_head", mark, DAY, LOG, 0, LOG, hex(1), "[]", LOG, 0, 1, cap);
      t.run("box_put", LOG, 0, id, "Ymx", 3, DAY, LOG, mark);
      return landed;
    };
    expect(put("b1", "id1", 2)).toBe(1);
    expect(put("b2", "id2", 2)).toBe(1);
    expect(put("b3", "id3", 2)).toBe(0);
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_boxes`)).toBe(2);
    expect(t.all("box_index", LOG, "", 10).map(r => r.box_id)).toEqual(["id1", "id2"]);
    expect(t.all("box_index", LOG, "", 10)[0]).toEqual({ box_id: "id1", set_gen: 0, bytes: 3 });
  });

  it("a page carries its first whole entry, then entries up to the byte bound", () => {
    const t = fresh();
    created(t);
    entry(t, 1, "e1", "m0", {}, 300_000);
    entry(t, 2, "e2", "m0", {}, 300_000);
    entry(t, 3, "e3", "m0", {}, 4096);
    // MUTATION: the first entry held to the bound — a 2 MiB checkpoint is never served.
    expect(t.all("page", LOG, 1, LOG, 100, 256).map(r => r.rev)).toEqual([1]);
    expect(t.all("page", LOG, 1, LOG, 524288, 256).map(r => r.rev)).toEqual([1]);
    expect(t.all("page", LOG, 2, LOG, 524288, 256).map(r => r.rev)).toEqual([2, 3]);
    expect(t.all("genesis_row", LOG)).toEqual([
      {
        rev: 0,
        prev_hash: hex(0),
        entry_hash: "e0",
        clear: "Yw==",
        sealed_hash: "sh",
        removal_hash: "rh",
        receipt: "rcpt",
        at_day: DAY,
      },
    ]);
  });
});

describe("owner calls and the replay table", () => {
  it("takes a signature once, counts only the call that took it, and holds the minute's bound", () => {
    const t = fresh();
    created(t);
    const take = (sig: string, mark: string, perMin = 60) =>
      t.run("replay_take", sig, 100, mark, LOG, 100, perMin, LOG, DAY, 2000);
    expect(take("s1", "m1")).toBe(1);
    t.run("counter_if_mark", LOG, "owner_min", 100, "s1", "m1");
    // The same signature again: nothing taken, and its run counts nothing.
    expect(take("s1", "m2")).toBe(0);
    // MUTATION: the count unguarded by the mark — a replay burns the owner's budget.
    t.run("counter_if_mark", LOG, "owner_min", 100, "s1", "m2");
    expect(t.all("owner_counts", LOG, 100, DAY)).toEqual([{ kind: "owner_min", n: 1 }]);
    expect(take("s2", "m3", 1)).toBe(0);
    t.run("replay_prune", 101, 64);
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_replay`)).toBe(0);
  });
});

describe("the group index", () => {
  it("puts only into the caller's own index, under its bounds, and counts only what it wrote", () => {
    const t = fresh();
    const IX = hex(0x1d);
    t.run("index_pin_insert", IX, "user-1", hex(0x2d), DAY);
    const put = (who: string, id: string, mark: string, cap = 256, puts = 16) => {
      const n = t.run(
        "index_put",
        IX,
        id,
        "blob",
        mark,
        DAY,
        IX,
        who,
        IX,
        cap,
        who,
        DAY,
        puts,
        IX,
        id,
      );
      t.run("index_count", who, DAY, IX, id, mark);
      return n;
    };
    expect(put("user-1", "e1", "m1")).toBe(1);
    // MUTATION: the pin unchecked — another account writes into this index.
    expect(put("user-2", "e2", "m2")).toBe(0);
    expect(put("user-1", "e1", "m3")).toBe(0);
    expect(put("user-1", "e3", "m4", 1)).toBe(0);
    expect(t.all("index_facts", IX, IX, "e1", "user-1", DAY)).toEqual([
      { entries: 1, present: 1, puts: 1 },
    ]);
    expect(t.run("index_pin_insert", IX, "user-2", hex(0x3d), DAY)).toBe(0);
  });

  it("prunes only the named entries, only under the signature this call took", () => {
    const t = fresh();
    const IX = hex(0x1d);
    t.run("index_pin_insert", IX, "user-1", hex(0x2d), DAY);
    for (const [id, mark] of [
      ["e1", "m1"],
      ["e2", "m2"],
      ["e3", "m3"],
    ]) {
      t.run(
        "index_put",
        IX,
        id,
        "blob",
        mark,
        DAY,
        IX,
        "user-1",
        IX,
        256,
        "user-1",
        DAY,
        16,
        IX,
        id,
      );
    }
    t.sqlite
      .prepare(`INSERT INTO group_index VALUES (?, 'e1', 'blob', 'mx', ?)`)
      .run(hex(0x1e), DAY);
    expect(t.run("replay_take_plain", "s1", 100, "k1")).toBe(1);
    expect(t.run("index_prune", IX, list(["e1", "e2", "e9"]), "s1", "k1")).toBe(2);
    expect(t.all("index_count_all", IX)).toEqual([{ n: 1 }]);
    // Another index's entry of the same id stays.
    expect(t.scalar(`SELECT COUNT(*) FROM group_index WHERE index_id = ?`, hex(0x1e))).toBe(1);
    // MUTATION: the delete unguarded by the taken signature — a replayed prune
    // (its replay insert a no-op) deletes again.
    expect(t.run("replay_take_plain", "s1", 100, "k2")).toBe(0);
    expect(t.run("index_prune", IX, list(["e3"]), "s1", "k2")).toBe(0);
    expect(t.all("index_count_all", IX)).toEqual([{ n: 1 }]);
  });
});

describe("the prune (group-log-prune): housekeeping that deletes no log", () => {
  const PRUNE = [
    ["advance_oldest", DAY - 30, DAY - 30, 500],
    ["prune_entries", 500],
    ["strip_kept", 500],
  ] as const;

  it("prunes below a 30-day-old rekey, keeps the clear of roots and key changes, and the last 16 roots whole", () => {
    const t = fresh();
    created(t);
    // rev 1..20 old roots, 21 an old admin-key change, 23 and 24 plain entries,
    // 30 a rekey of 40 days ago: everything below 30 not kept goes.
    for (let r = 1; r <= 20; r++) entry(t, r, `e${r}`, "m0", { root: 1 }, 4096, DAY - 60);
    entry(t, 21, "e21", "m0", { keychain: 1 }, 4096, DAY - 50);
    entry(t, 23, "e23", "m0", {}, 4096, DAY - 45);
    entry(t, 24, "e24", "m0", {}, 4096, DAY - 41);
    entry(t, 30, "e30", "m0", { rekey: 1 }, 4096, DAY - 40);
    expect(t.run("advance_oldest", DAY - 30, DAY - 30, 500)).toBe(1);
    expect(t.scalar(`SELECT oldest_rev FROM group_logs WHERE log_id = ?`, LOG)).toBe(30);
    t.run("prune_entries", 500);
    t.run("strip_kept", 500);
    const rows = t.q(
      `SELECT rev, whole FROM group_log_entries WHERE log_id = ? ORDER BY rev`,
      LOG,
    ) as { rev: number; whole: number }[];
    // MUTATION: the kept rule dropped — the owner's key chain is pruned with the rest.
    expect(rows.map(r => r.rev)).toEqual([...Array.from({ length: 22 }, (_, i) => i), 30]);
    const whole = Object.fromEntries(rows.map(r => [r.rev, r.whole]));
    // The last 16 roots (5..20) whole, the older roots (0..4) and the key change (21) clear only.
    for (let r = 5; r <= 20; r++) expect({ r, whole: whole[r] }).toEqual({ r, whole: 1 });
    for (const r of [0, 1, 2, 3, 4, 21]) expect({ r, whole: whole[r] }).toEqual({ r, whole: 0 });
    expect(
      t.scalar(`SELECT sealed FROM group_log_entries WHERE log_id = ? AND rev = 21`, LOG),
    ).toBeNull();
    expect(t.all("kept_page", LOG, 0, LOG, 1 << 20, 256).length).toBe(22);
    // MUTATION: kept_more approximate — the reader is told more follow when none do.
    expect(t.all("kept_more", LOG, 21)).toEqual([{ more: 0 }]);
    expect(t.all("kept_more", LOG, 5)).toEqual([{ more: 1 }]);
  });

  it("an idle live log of any age is never deleted", () => {
    const t = fresh();
    created(t);
    entry(t, 1, "e1", "m0", {}, 4096, DAY - 900);
    t.sqlite.exec(`UPDATE group_logs SET last_seen_day = ${DAY - 900}`);
    for (const [name, ...args] of PRUNE) t.run(name, ...args);
    expect(t.scalar(`SELECT COUNT(*) FROM group_logs WHERE log_id = ?`, LOG)).toBe(1);
    expect(t.scalar(`SELECT state FROM group_logs WHERE log_id = ?`, LOG)).toBe("live");
    // No rekey older than 30 days: nothing below one to prune.
    expect(t.scalar(`SELECT COUNT(*) FROM group_log_entries WHERE log_id = ?`, LOG)).toBe(2);
  });

  it("an ended log keeps its row, its owner chain and its final entry, whole, however old", () => {
    const t = fresh();
    created(t);
    // The final sweep left the final entry (rev 31) and the owner chain's clears (genesis, the
    // transfer at 29) alone, ended 400 days ago, below an oldest_rev above it and after an old
    // rekey.
    entry(t, 29, "e29", "m0", { keychain: 1, root: 1, owner: 1 }, 4096, DAY - 402);
    entry(t, 30, "e30", "m0", { rekey: 1 }, 4096, DAY - 401);
    entry(t, 31, "e31", "m0", {}, 4096, DAY - 400);
    t.run("final_entries", LOG, 31, LOG, "m0");
    t.run("final_strip_chain", LOG, 31, LOG, "m0");
    t.sqlite.exec(
      `UPDATE group_logs SET state = 'deleted', final_day = ${DAY - 400}, oldest_rev = 100`,
    );
    // MUTATION: `g.state = 'live'` dropped from the entry statements — the final entry goes.
    for (const [name, ...args] of PRUNE) t.run(name, ...args);
    expect(t.scalar(`SELECT COUNT(*) FROM group_logs WHERE log_id = ?`, LOG)).toBe(1);
    expect(
      t.q(`SELECT rev, whole FROM group_log_entries WHERE log_id = ? ORDER BY rev`, LOG),
    ).toEqual([
      { rev: 0, whole: 0 },
      { rev: 29, whole: 0 },
      { rev: 31, whole: 1 },
    ]);
    expect(t.all("final_entry", LOG)).toHaveLength(1);
    expect(t.all("owner_chain", LOG, LOG, 65).map(r => r.rev)).toEqual([29]);
  });

  it("prunes spent tokens after day + 1, taken signatures after 4 minutes, counts after their period", () => {
    const t = fresh();
    t.sqlite.exec(
      `INSERT INTO group_log_spent VALUES ('a', ${DAY - 2}), ('b', ${DAY - 1}), ('c', ${DAY})`,
    );
    t.run("prune_spent", DAY - 1, 500);
    expect(t.q(`SELECT token_hash FROM group_log_spent ORDER BY token_hash`)).toEqual([
      { token_hash: "b" },
      { token_hash: "c" },
    ]);
    t.sqlite
      .exec(`INSERT INTO group_log_counters VALUES ('${LOG}', 'owner_min', 99, 1), ('${LOG}', 'owner_min', 100, 1),
      ('${LOG}', 'admin_day', ${DAY - 1}, 1), ('${LOG}', 'admin_day', ${DAY}, 1),
      ('${LOG}', 'full_day', ${DAY - 1}, 4), ('${LOG}', 'full_day', ${DAY}, 1)`);
    t.run("prune_counters", 100, DAY, 500);
    expect(t.q(`SELECT kind, period FROM group_log_counters ORDER BY kind, period`)).toEqual([
      { kind: "admin_day", period: DAY },
      { kind: "full_day", period: DAY },
      { kind: "owner_min", period: 100 },
    ]);
  });
});

describe("log-issue's count (tests/vectors/log-issue-ops.json)", () => {
  const ISSUE: Record<string, string> = Object.fromEntries(
    (
      JSON.parse(readFileSync(join(__dirname, "..", "vectors", "log-issue-ops.json"), "utf8")) as {
        name: string;
        sql: string;
      }[]
    ).map(o => [o.name, o.sql]),
  );

  it("counts per account, device, key day and label, only where the write applied, and holds the count it read", () => {
    const t = fresh();
    const applied = (key: string, ok: 0 | 1) =>
      t.sqlite
        .prepare(
          `INSERT INTO idempotency_log (key, op, request_digest, applied, answer, created_at) VALUES (?, 'log.issue', 'd', ?, '{}', 0)`,
        )
        .run(key, ok);
    const add = (key: string, device: string, label: string, n: number) =>
      Number(
        t.sqlite.prepare(ISSUE["count issued"]).run("user-1", device, DAY, label, n, key).changes,
      );
    const read = (device: string, label: string, day = DAY) =>
      t.sqlite.prepare(ISSUE["this device's key day"]).get("user-1", device, day, label) as {
        tokens: number;
      };
    const guard = (device: string, label: string, n: number) =>
      (
        t.sqlite.prepare(`SELECT (${ISSUE.guard}) AS ok`).get("user-1", device, DAY, label, n) as {
          ok: number;
        }
      ).ok;
    expect(read("ios-a", "write")).toEqual({ tokens: 0 });
    applied("k1", 1);
    applied("k2", 1);
    applied("k3", 0);
    expect(add("k1", "ios-a", "write", 64)).toBe(1);
    expect(add("k2", "ios-a", "write", 64)).toBe(1);
    // MUTATION: the add unguarded by the write's record — a refused write counts.
    expect(add("k3", "ios-a", "write", 64)).toBe(0);
    expect(read("ios-a", "write")).toEqual({ tokens: 128 });
    // Each device, label and key day its own count.
    expect(add("k1", "ios-b", "write", 64)).toBe(1);
    expect(add("k1", "ios-a", "read", 64)).toBe(1);
    expect(read("ios-b", "write")).toEqual({ tokens: 64 });
    expect(read("ios-a", "read")).toEqual({ tokens: 64 });
    expect(read("ios-a", "write", DAY + 1)).toEqual({ tokens: 0 });
    expect(guard("ios-a", "write", 128)).toBe(1);
    expect(guard("ios-a", "write", 64)).toBe(0);
    expect(() =>
      t.sqlite.prepare(ISSUE["count issued"]).run("user-1", "ios-a", DAY, "admin", 1, "k1"),
    ).toThrow(/CHECK/);
  });
});
