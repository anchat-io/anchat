/**
 * `prune-spaces`, EXECUTED.
 *
 * The Go test holds the function around its statements; text cannot show what a
 * DELETE removes. This runs the exact statements the function sends — written to
 * tests/vectors/prune-spaces-ops.json by serverless/prune-spaces/function_test.go,
 * which fails when the code stops producing them — against a real SQLite with
 * db/schema.server.sql.
 *
 * What is held is the rule, not the mechanism: the seats, mutes and camera
 * decisions of a Space that ended go once no seat of it is held or still owed its
 * release at the SFU; the Space's own row stays, which is what tells a Space
 * that was pruned from one that never existed; a Space that is live, or that is
 * owed a release, loses nothing; and a statement given the id of one of those
 * deletes nothing either.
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
const V = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "prune-spaces-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
const SELECT = V.select[0];
const KEPT = V.kept[0];

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Row = Record<string, unknown>;
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Row[];

/** A Space; `endedAt` null is a live one. */
function space(id: string, endedAt: string | null, endsAt: string | null = null): void {
  db.prepare(
    `INSERT INTO spaces (space_id, conversation_id, host_user_id, host_tier, started_at, ends_at, ended_at, end_reason)
     VALUES (?, 'g1', 'host', 'VIP', '2026-10-30T10:00:00.000Z', ?, ?, ?)`,
  ).run(id, endsAt, endedAt, endedAt ? "HOST" : null);
}
/** A seat: `left` and `released` are times or null. */
function seat(
  spaceId: string,
  key: string,
  left: string | null,
  released: string | null,
  extra: { onStage?: string; kicked?: string; hand?: string } = {},
): void {
  db.prepare(
    `INSERT INTO space_participants
       (space_id, seat_key, user_id, device_id, joined_at, last_seen_at, left_at, released_at,
        on_stage_at, kicked_at, hand_raised_at, session_device_id)
     VALUES (?, ?, ?, ?, '2026-10-30T10:01:00.000Z', '2026-10-30T10:02:00.000Z', ?, ?, ?, ?, ?, 'did-' || ?)`,
  ).run(
    spaceId,
    key,
    `user-${key}`,
    `dev-${key}`,
    left,
    released,
    extra.onStage ?? null,
    extra.kicked ?? null,
    extra.hand ?? null,
    key,
  );
}
function mutes(spaceId: string): void {
  for (const t of ["space_mutes", "space_video_mutes"]) {
    db.prepare(
      `INSERT INTO ${t} (space_id, user_id, muted, changed_at, by_user_id)
       VALUES (?, 'someone', 1, '2026-10-30T10:03:00.000Z', 'host')`,
    ).run(spaceId);
  }
}
const END = "2026-10-30T11:00:00.000Z";
const SETTLED = "2026-10-30T11:00:05.000Z";

/** What a run does: the Spaces the read selects, one commit for them. */
function run(limit = 50): { selected: string[]; deleted: number[] } {
  const selected = all(SELECT.sql, limit).map(r => String(r.space_id));
  if (selected.length === 0) return { selected, deleted: [] };
  const deleted: number[] = [];
  db.exec("BEGIN");
  for (const op of V.prune)
    deleted.push(Number(db.prepare(op.sql).run(JSON.stringify(selected)).changes));
  db.exec("COMMIT");
  return { selected, deleted };
}
const count = (table: string, spaceId: string) =>
  Number(all(`SELECT COUNT(*) AS n FROM ${table} WHERE space_id = ?`, spaceId)[0].n);
const rowsOf = (spaceId: string) => ({
  seats: count("space_participants", spaceId),
  mutes: count("space_mutes", spaceId),
  videoMutes: count("space_video_mutes", spaceId),
});
const kept = () => {
  const r = all(KEPT.sql)[0];
  return { owed: Number(r.owed), held: Number(r.held) };
};

describe("an ended Space whose seats are all released", () => {
  test("loses its seats, with the hand and the stage they carry, its mutes and its camera decisions", () => {
    space("s1", END);
    seat("s1", "a", END, SETTLED, { onStage: "x", hand: "y" });
    seat("s1", "b", END, SETTLED, { kicked: "2026-10-30T10:30:00.000Z" });
    mutes("s1");

    const { selected, deleted } = run();

    expect(selected).toEqual(["s1"]);
    // mutes, camera decisions, seats.
    expect(deleted).toEqual([1, 1, 2]);
    expect(rowsOf("s1")).toEqual({ seats: 0, mutes: 0, videoMutes: 0 });
  });

  test("keeps its own row: a pruned Space is still told from one that never existed", () => {
    space("s1", END);
    seat("s1", "a", END, SETTLED);
    mutes("s1");
    // (No server call history is kept: migration 0247 dropped
    // `call_history`; a call's history is each device's own.)

    run();

    const row = all(`SELECT space_id, ended_at, end_reason FROM spaces WHERE space_id = 's1'`);
    // MUTATION: the Space deleted with its rows — space-join, -kick, -hand and
    // the others would answer a pruned Space as one that never existed.
    expect(row).toEqual([{ space_id: "s1", ended_at: END, end_reason: "HOST" }]);
    expect(all(`SELECT space_id FROM spaces WHERE space_id = 'never'`)).toEqual([]);
  });

  test("is selected once: a Space with nothing left is not read again", () => {
    space("s1", END);
    seat("s1", "a", END, SETTLED);

    expect(run().selected).toEqual(["s1"]);
    expect(run().selected).toEqual([]);
  });

  test("a Space that was never joined (nothing in any table) is never selected", () => {
    space("empty", END);

    expect(run().selected).toEqual([]);
  });

  test("a mute that landed after the seats were pruned is found by the next run", () => {
    space("s1", END);
    seat("s1", "a", END, SETTLED);
    run();
    mutes("s1");

    const again = run();

    expect(again.selected).toEqual(["s1"]);
    expect(rowsOf("s1")).toEqual({ seats: 0, mutes: 0, videoMutes: 0 });
  });
});

describe("what is kept", () => {
  test("a live Space loses nothing, whatever its freed seats say", () => {
    space("live", null);
    seat("live", "a", END, SETTLED);
    seat("live", "b", null, null);
    mutes("live");

    expect(run().selected).toEqual([]);
    expect(rowsOf("live")).toEqual({ seats: 2, mutes: 1, videoMutes: 1 });
  });

  test("a Space past its time limit that space-reap has not ended is not ended", () => {
    space("late", null, "2026-10-30T10:30:00.000Z");
    seat("late", "a", END, SETTLED);

    expect(run().selected).toEqual([]);
    expect(rowsOf("late").seats).toBe(1);
  });

  test("an ended Space with a freed seat still owed its SFU release loses nothing — not its settled seats, not its mutes", () => {
    space("owed", END);
    seat("owed", "a", END, SETTLED);
    seat("owed", "b", END, null); // freed by the end; the kick has not landed
    mutes("owed");

    const { selected } = run();

    // MUTATION: the release not looked at — the session the SFU still admits
    // is forgotten with the seat that names it.
    expect(selected).toEqual([]);
    expect(rowsOf("owed")).toEqual({ seats: 2, mutes: 1, videoMutes: 1 });
    expect(kept()).toEqual({ owed: 1, held: 0 });
  });

  test("the same Space is pruned on the run after its last seat is settled", () => {
    space("owed", END);
    seat("owed", "b", END, null);
    mutes("owed");
    expect(run().selected).toEqual([]);

    db.exec(`UPDATE space_participants SET released_at = '${SETTLED}' WHERE space_id = 'owed'`);

    expect(run().selected).toEqual(["owed"]);
    expect(rowsOf("owed")).toEqual({ seats: 0, mutes: 0, videoMutes: 0 });
    expect(kept()).toEqual({ owed: 0, held: 0 });
  });

  test("a seat held in an ended Space is never expected: it stays, counted apart from the owed", () => {
    space("broken", END);
    seat("broken", "a", null, null);
    space("owed", END);
    seat("owed", "b", END, null);

    expect(run().selected).toEqual([]);
    expect(rowsOf("broken").seats).toBe(1);
    expect(kept()).toEqual({ owed: 1, held: 1 });
  });

  test("a Space kept does not hold the others back: they are pruned in the same run", () => {
    space("owed", "2026-10-30T09:00:00.000Z");
    seat("owed", "a", END, null);
    space("done", END);
    seat("done", "b", END, SETTLED);
    mutes("done");

    expect(run().selected).toEqual(["done"]);
    expect(rowsOf("owed").seats).toBe(1);
    expect(rowsOf("done")).toEqual({ seats: 0, mutes: 0, videoMutes: 0 });
  });
});

describe("the order and the size of a run", () => {
  test("oldest end first, and a batch is cut at its size", () => {
    space("c", "2026-10-30T13:00:00.000Z");
    space("a", "2026-10-30T11:00:00.000Z");
    space("b", "2026-10-30T12:00:00.000Z");
    for (const id of ["a", "b", "c"]) seat(id, id, END, SETTLED);

    expect(run(2).selected).toEqual(["a", "b"]);
    expect(rowsOf("c").seats).toBe(1);
    expect(run(2).selected).toEqual(["c"]);
  });
});

describe("the statements hold the contract themselves", () => {
  // The read and the commit are two steps: a Space selected that stopped
  // qualifying in between loses nothing.
  const prune = (ids: string[]) => {
    db.exec("BEGIN");
    const deleted = V.prune.map(op => Number(db.prepare(op.sql).run(JSON.stringify(ids)).changes));
    db.exec("COMMIT");
    return deleted;
  };

  test("a live Space named to them loses nothing", () => {
    space("live", null);
    seat("live", "a", END, SETTLED);
    mutes("live");

    expect(prune(["live"])).toEqual([0, 0, 0]);
    expect(rowsOf("live")).toEqual({ seats: 1, mutes: 1, videoMutes: 1 });
  });

  test("an ended Space with a seat owed or held, named to them, loses nothing", () => {
    space("owed", END);
    seat("owed", "a", END, null);
    seat("owed", "b", END, SETTLED);
    mutes("owed");
    space("held", END);
    seat("held", "c", null, null);
    mutes("held");

    expect(prune(["owed", "held"])).toEqual([0, 0, 0]);
    expect(rowsOf("owed")).toEqual({ seats: 2, mutes: 1, videoMutes: 1 });
    expect(rowsOf("held")).toEqual({ seats: 1, mutes: 1, videoMutes: 1 });
  });

  test("an id of no Space loses nothing, and the ids are only those named", () => {
    space("s1", END);
    seat("s1", "a", END, SETTLED);
    space("s2", END);
    seat("s2", "b", END, SETTLED);

    expect(prune(["nope", "s1"])).toEqual([0, 0, 1]);
    expect(rowsOf("s2").seats).toBe(1);
  });
});
