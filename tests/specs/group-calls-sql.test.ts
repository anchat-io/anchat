/**
 * Group calls of up to four on ANONYMOUS SEATS, EXECUTED (migration 0249).
 *
 * The exact statements the seat ops and the reaper commit — written to
 * tests/vectors/group-call-seats-ops.json by serverless/oramahost's Go tests,
 * which fail when the code stops producing them — run here against a real
 * SQLite with db/schema.server.sql, a commit failing as the host fails it:
 * whole.
 *
 * What each case holds: nothing in a group call names a person or a device; a
 * 1:1 call is escalated once and the loser is told the winner; a seat is proven
 * by its secret or its cap, and a refused op changes nothing; one device per
 * seat (SEAT_TAKEN) until the seat falls quiet for 20 s; join_seq is the
 * call's max + 1; four seats at most; every change bumps the version; a
 * departure ends the call by the end rule (EMPTY / UNANSWERED); the reaper
 * misses at 30 s, silences at 90 s, sweeps at 12 h and deletes an ended call
 * after 10 minutes; a cap's ops are budgeted, and its stamps pruned.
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
const VECTORS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "group-call-seats-ops.json"), "utf8"),
) as { name: string; ops: Op[] }[];
const V = (name: string): Op[] => {
  const v = VECTORS.find(x => x.name === name);
  if (!v) throw new Error(`no vector "${name}"`);
  return v.ops;
};

const NOW = 1_800_000_000;
const CALL1 = "a1".repeat(16);
const CALL2 = "a2".repeat(16);
const SEAT = { A: "b1".repeat(16), B: "b2".repeat(16), C: "b3".repeat(16), D: "b4".repeat(16) };
const CAP = { A: "c1".repeat(16), B: "c2".repeat(16), C: "c3".repeat(16), C2: "c4".repeat(16) };

let db: DatabaseSync;
type Row = Record<string, unknown>;
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Row[];
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];

/** Run a commit whole (a failing statement rolls back all of it, as the host
 *  does) and return the verdict it recorded and, for a create, the winner. */
function run(ops: Op[]): { verdict: string; winner?: string; rows: Row[][] } {
  const rows: Row[][] = [];
  db.exec("BEGIN");
  try {
    for (const op of ops) {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      rows.push(op.kind === "query" ? (st.all(...args) as Row[]) : (st.run(...args), []));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  const at = ops.findIndex(o => o.sql.startsWith("SELECT topic AS verdict"));
  const w = ops.findIndex(o => o.sql.startsWith("SELECT call_id AS winner"));
  return {
    verdict: at >= 0 ? String(rows[at][0]?.verdict) : "",
    winner: w >= 0 ? (rows[w][0]?.winner as string | undefined) : undefined,
    rows,
  };
}

const call = (id = CALL1) => one(`SELECT * FROM group_calls WHERE call_id = ?`, id);
const seat = (s: string) => one(`SELECT * FROM group_call_seats WHERE seat_id = ?`, s);
const seats = (id = CALL1) =>
  all(
    `SELECT seat_id, state, left_reason, join_seq, bound_cap FROM group_call_seats WHERE call_id = ? ORDER BY seat_id`,
    id,
  );
/** A snapshot of both tables: a refused op must leave it as it was. */
const snapshot = () =>
  JSON.stringify([
    all(`SELECT * FROM group_calls ORDER BY call_id`),
    all(`SELECT * FROM group_call_seats ORDER BY seat_id`),
  ]);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

describe("the tables name nobody", () => {
  it("neither group call table has a user or a device column (no-pair-at-rest's rule, here too)", () => {
    for (const t of ["group_calls", "group_call_seats"]) {
      const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map(
        c => c.name,
      );
      // MUTATION: a party's account or device kept beside its seat.
      expect(cols.filter(c => /user|device/.test(c))).toEqual([]);
    }
    expect(all(`SELECT name FROM sqlite_master WHERE name = 'group_call_parties'`)).toEqual([]);
  });
});

describe("create: a 1:1 call becomes a group call, once", () => {
  it("the call, the adder's seat joined on its cap, the others ringing", () => {
    expect(run(V("create: A escalates on capA, ringing B and C")).verdict).toBe("");
    expect(call()).toMatchObject({ media: "VIDEO", started_s: NOW, ended_s: null, version: 1 });
    expect(seats()).toEqual([
      { seat_id: SEAT.A, state: "joined", left_reason: null, join_seq: 1, bound_cap: CAP.A },
      { seat_id: SEAT.B, state: "ringing", left_reason: null, join_seq: 0, bound_cap: null },
      { seat_id: SEAT.C, state: "ringing", left_reason: null, join_seq: 0, bound_cap: null },
    ]);
    // The secret is never stored, only its hash.
    expect(String(seat(SEAT.A)!.secret_hash)).not.toBe("11".repeat(32));
    // The commit's own mark is gone with it.
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });

  it("a retry of the same create changes nothing and is answered", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    const before = snapshot();
    // MUTATION: a replay answered as a conflict — the adder's lost answer
    // turns into "someone else escalated".
    expect(run(V("create: A escalates on capA, ringing B and C")).verdict).toBe("OK:replayed");
    expect(snapshot()).toBe(before);
  });

  it("the other party escalating the same 1:1 call is told the winner's call, and writes nothing", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    const before = snapshot();
    const r = run(V("create: B escalates the same 1:1 call on capB2"));
    expect(r.verdict).toBe("CONFLICT:origin_call_escalated");
    expect(r.winner).toBe(CALL1);
    expect(call(CALL2)).toBeUndefined();
    expect(snapshot()).toBe(before);
  });
});

describe("join: one device per seat, the later joiner offers", () => {
  beforeEach(() => run(V("create: A escalates on capA, ringing B and C")));

  it("a ringing seat joins on its cap at the call's max join_seq + 1, and the version moves", () => {
    expect(run(V("join: B on capB")).verdict).toBe("");
    expect(seat(SEAT.B)).toMatchObject({
      state: "joined",
      join_seq: 2,
      bound_cap: CAP.B,
      last_beat_s: NOW + 2,
    });
    expect(call()!.version).toBe(2);
    run(V("join: C on capC"));
    // MUTATION: join_seq + 1 of the seat's own (0 → 1) — two joiners on one epoch.
    expect(seat(SEAT.C)).toMatchObject({ state: "joined", join_seq: 3, bound_cap: CAP.C });
  });

  it("a wrong secret is SEAT_REFUSED and changes nothing", () => {
    const before = snapshot();
    expect(run(V("join: B with a wrong secret")).verdict).toBe("SEAT_REFUSED:seat");
    expect(snapshot()).toBe(before);
  });

  it("a seat joined on another cap that still beats is SEAT_TAKEN; once quiet for 20 s it re-binds", () => {
    run(V("join: B on capB"));
    expect(run(V("join: B on capA")).verdict).toBe("SEAT_TAKEN:seat_taken");
    run(V("join: C on capC"));
    const before = snapshot();
    // C's second device, at once: "answered on another device".
    expect(run(V("join: C on capC2 at once")).verdict).toBe("SEAT_TAKEN:seat_taken");
    expect(snapshot()).toBe(before);
    // MUTATION: no re-bind — an app restart on a fresh cap locks its own seat
    // out until the reaper.
    expect(run(V("join: C on capC2 after 30 s")).verdict).toBe("");
    expect(seat(SEAT.C)).toMatchObject({ state: "joined", bound_cap: CAP.C2, join_seq: 4 });
  });

  it("a cap bound in another call serves no second one", () => {
    db.prepare(
      `INSERT INTO group_call_seats (call_id, seat_id, secret_hash, bound_cap, join_seq, state, invited_s)
       VALUES ('${"a9".repeat(16)}', '${"b9".repeat(16)}', 'h', ?, 1, 'joined', ?)`,
    ).run(CAP.B, NOW);
    const before = snapshot();
    expect(run(V("join: B on capB")).verdict).toBe("CONFLICT:call_cap_used");
    expect(snapshot()).toBe(before);
  });

  it("a seat gone SILENT comes back while the call is live", () => {
    run(V("join: B on capB"));
    run(V("join: C on capC"));
    // A and C beat recently; B fell silent.
    db.prepare(`UPDATE group_call_seats SET last_beat_s = ? WHERE seat_id IN (?, ?)`).run(
      NOW + 95,
      SEAT.A,
      SEAT.C,
    );
    run(V("reap at +100 s"));
    expect(seat(SEAT.B)).toMatchObject({ state: "gone", left_reason: "SILENT" });
    expect(call()!.ended_s).toBeNull();
    expect(run(V("join: B again on capB after 120 s")).verdict).toBe("");
    expect(seat(SEAT.B)).toMatchObject({ state: "joined", left_reason: null, join_seq: 4 });
  });
});

describe("add: from a joined seat on its cap, four seats at most", () => {
  beforeEach(() => {
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
    run(V("join: C on capC"));
  });

  it("adds a ringing seat and moves the version", () => {
    const v = call()!.version as number;
    expect(run(V("add: A adds D on capA")).verdict).toBe("");
    expect(seat(SEAT.D)).toMatchObject({
      state: "ringing",
      join_seq: 0,
      bound_cap: null,
      invited_s: NOW + 4,
    });
    expect(call()!.version).toBe(v + 1);
  });

  it("a fifth seat is GROUP_CALL_FULL", () => {
    run(V("add: A adds D on capA"));
    const before = snapshot();
    // MUTATION: the bound counted on joined seats only — four joined plus one ringing.
    expect(run(V("add: A adds E on capA")).verdict).toBe("GROUP_CALL_FULL:group_call_full");
    expect(snapshot()).toBe(before);
  });

  it("only the cap the seat is bound to adds from it", () => {
    const before = snapshot();
    expect(run(V("add: B's seat on capA")).verdict).toBe("SEAT_REFUSED:seat");
    expect(snapshot()).toBe(before);
  });

  it("a seat id the call holds is refused, never overwritten", () => {
    run(V("add: A adds D on capA"));
    run(V("decline: D on capD"));
    expect(run(V("add: A re-adds the seat id of C")).verdict).toBe(
      "VALIDATION_FAILED:seat_id_taken",
    );
  });
});

describe("decline, heartbeat, leave and the end rule", () => {
  beforeEach(() => {
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
    run(V("join: C on capC"));
    run(V("add: A adds D on capA"));
  });

  it("a ringing seat declines; a joined one is answered as it stands", () => {
    expect(run(V("decline: D on capD")).verdict).toBe("");
    expect(seat(SEAT.D)).toMatchObject({ state: "gone", left_reason: "DECLINED" });
    expect(call()!.ended_s).toBeNull();
    const before = snapshot();
    expect(run(V("decline: B on capB")).verdict).toBe("OK:unchanged");
    expect(snapshot()).toBe(before);
  });

  it("a heartbeat stamps the seat and moves no version; another cap's is SEAT_REFUSED", () => {
    const v = call()!.version;
    expect(run(V("heartbeat: B on capB")).verdict).toBe("");
    expect(seat(SEAT.B)!.last_beat_s).toBe(NOW + 7);
    expect(call()!.version).toBe(v);
    expect(run(V("heartbeat: B on capC")).verdict).toBe("SEAT_REFUSED:seat");
  });

  it("a beat takes a party silent past 90 s out at once, moves the version once, and the call goes on", () => {
    run(V("decline: D on capD"));
    // C beat lately; A has not since the create.
    db.prepare(`UPDATE group_call_seats SET last_beat_s = ? WHERE seat_id = ?`).run(
      NOW + 95,
      SEAT.C,
    );
    const v = call()!.version as number;
    expect(run(V("heartbeat: B on capB after 100 s")).verdict).toBe("");
    // MUTATION: left to the reaper — A shows joined to everyone for up to 30 s more.
    expect(seat(SEAT.A)).toMatchObject({ state: "gone", left_reason: "SILENT" });
    expect(seat(SEAT.B)).toMatchObject({ state: "joined", last_beat_s: NOW + 100 });
    expect(seat(SEAT.C)!.state).toBe("joined");
    expect(call()).toMatchObject({ version: v + 1, ended_s: null });
  });

  it("a beat that leaves its seat alone ends the call by the end rule", () => {
    expect(run(V("heartbeat: B on capB after 100 s")).verdict).toBe("");
    // D's ring is past its window too: MISSED; A and C SILENT; B alone ends it EMPTY.
    expect(seat(SEAT.D)).toMatchObject({ state: "gone", left_reason: "MISSED" });
    expect(call()).toMatchObject({ ended_s: NOW + 100, end_reason: "EMPTY" });
  });

  it("a beat leaves a ring its window and a grace; the reaper's rule is its own", () => {
    // D was rung at +4: at +40 its ring is 36 s old, past the 30 s window, within the grace.
    db.prepare(`UPDATE group_call_seats SET last_beat_s = ? WHERE seat_id IN (?, ?)`).run(
      NOW + 35,
      SEAT.A,
      SEAT.C,
    );
    expect(run(V("heartbeat: B on capB after 40 s")).verdict).toBe("");
    // MUTATION: the reaper's cut in the beat — a ring cut short as the phone still rings.
    expect(seat(SEAT.D)!.state).toBe("ringing");
    run(V("reap at +40 s"));
    expect(seat(SEAT.D)).toMatchObject({ state: "gone", left_reason: "MISSED" });
  });

  it("a beat answered as it stands (its seat not joined) changes nothing", () => {
    run(V("decline: D on capD"));
    run(V("leave: B on capB"));
    const before = snapshot();
    expect(run(V("heartbeat: B on capB after 100 s")).verdict).toBe("OK:unchanged");
    expect(snapshot()).toBe(before);
  });

  it("the call goes on while two are joined; the last but one leaving ends it EMPTY", () => {
    run(V("decline: D on capD"));
    expect(run(V("leave: A on capA")).verdict).toBe("");
    expect(call()!.ended_s).toBeNull();
    run(V("leave: B on capB"));
    // MUTATION: the end rule left to the reaper — C sits alone in a call for 90 s.
    expect(call()).toMatchObject({ ended_s: NOW + 8, end_reason: "EMPTY" });
    expect(seat(SEAT.C)).toMatchObject({ state: "gone", left_reason: "ENDED" });
    expect(seat(SEAT.A)!.left_reason).toBe("LEFT");
    // Ended: a heartbeat is told so; a leave is answered as it stands.
    expect(run(V("leave: C on capC")).verdict).toBe("OK:unchanged");
  });

  it("the last but one leaving ends it though someone rings", () => {
    run(V("leave: A on capA"));
    expect(call()!.ended_s).toBeNull();
    run(V("leave: B on capB"));
    // C joined, D ringing: with only two joined, either one leaving ends it for everyone.
    // MUTATION: the third rule removed — C waits for a ring its sender already stopped.
    expect(call()).toMatchObject({ ended_s: NOW + 8, end_reason: "EMPTY" });
    expect(seat(SEAT.C)).toMatchObject({ state: "gone", left_reason: "ENDED" });
    expect(seat(SEAT.D)).toMatchObject({ state: "gone", left_reason: "ENDED" });
  });
});

describe("with only two joined, either one leaving ends it for everyone", () => {
  beforeEach(() => {
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
  });

  for (const leaver of ["A", "B"] as const) {
    it(`one of the two (${leaver}) leaves while an invitee rings`, () => {
      expect(run(V(`leave: ${leaver} on cap${leaver}`)).verdict).toBe("");
      // MUTATION: the third rule removed — not ended, the other waits for C's ring.
      expect(call()).toMatchObject({ end_reason: "EMPTY" });
      expect(call()!.ended_s).not.toBeNull();
      expect(seat(SEAT.C)).toMatchObject({ state: "gone", left_reason: "ENDED" });
      expect(run(V("join: C on capC")).verdict).toBe("CONFLICT:call_not_live");
    });
  }

  it("also when a third had joined and left", () => {
    run(V("join: C on capC"));
    run(V("add: A adds D on capA"));
    run(V("leave: C on capC"));
    expect(call()!.ended_s).toBeNull();
    run(V("leave: A on capA"));
    expect(call()!.ended_s).not.toBeNull();
    expect(seat(SEAT.D)).toMatchObject({ state: "gone", left_reason: "ENDED" });
  });

  it("while two stay joined the leaver goes and the others go on", () => {
    run(V("join: C on capC"));
    run(V("add: A adds D on capA"));
    run(V("leave: A on capA"));
    expect(call()!.ended_s).toBeNull();
    expect(seat(SEAT.D)!.state).toBe("ringing");
  });

  it("a decline ends nothing", () => {
    run(V("add: A adds D on capA"));
    run(V("decline: D on capD"));
    expect(call()!.ended_s).toBeNull();
  });

  it("one of the two silent past 90 s ends it though an invitee rings", () => {
    run(V("add: A adds D on capA"));
    db.prepare(`UPDATE group_call_seats SET invited_s = ? WHERE seat_id = ?`).run(NOW + 80, SEAT.D);
    expect(run(V("heartbeat: B on capB after 100 s")).verdict).toBe("");
    expect(seat(SEAT.A)).toMatchObject({ state: "gone", left_reason: "SILENT" });
    // MUTATION: the third rule removed — B waits on D's ring with A long gone.
    expect(call()).toMatchObject({ ended_s: NOW + 100, end_reason: "EMPTY" });
    expect(seat(SEAT.D)).toMatchObject({ state: "gone", left_reason: "ENDED" });
  });
});

describe("the call being created", () => {
  it("is not ended by the reaper while the other one of the two still rings", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    db.prepare(`UPDATE group_call_seats SET last_beat_s = ? WHERE seat_id = ?`).run(
      NOW + 35,
      SEAT.A,
    );
    db.prepare(`UPDATE group_call_seats SET invited_s = ? WHERE seat_id IN (?, ?)`).run(
      NOW + 35,
      SEAT.B,
      SEAT.C,
    );
    run(V("reap at +40 s"));
    // MUTATION: the rule written as "one joined ends it" — the call ends as it is created.
    expect(call()!.ended_s).toBeNull();
  });
});

describe("the host removes someone", () => {
  /** A hosted call: A (the host) and B and C joined, D ringing. */
  function hosted(host = "create: A escalates on capA as the host, ringing B and C") {
    run(V(host));
    run(V("join: B on capB"));
    run(V("join: C on capC"));
    run(V("add: A adds D on capA"));
  }

  it("the host's cap removes a joined seat: gone, LEFT, removed, the version moved", () => {
    hosted();
    expect(call()).toMatchObject({ host_seat_id: SEAT.A });
    const v = call()!.version as number;
    const r = run(V("remove: A removes C on capA"));
    expect(r.verdict).toBe("");
    expect(seat(SEAT.C)).toMatchObject({ state: "gone", left_reason: "LEFT", removed: 1 });
    expect(call()).toMatchObject({ version: v + 1, ended_s: null });
    // The answer names the host seat and the removed one.
    const calls = r.rows.find(rows => rows[0] && "host_seat_id" in rows[0])!;
    expect(calls[0]).toMatchObject({ host_seat_id: SEAT.A });
    // Removed again: answered as it stands, nothing changes.
    const before = snapshot();
    expect(run(V("remove: A removes C on capA")).verdict).toBe("OK:unchanged");
    expect(snapshot()).toBe(before);
  });

  it("a seat that is not the host's, or a cap not bound to it, is refused and changes nothing", () => {
    hosted();
    const before = snapshot();
    // MUTATION: no host check — any party removes anyone.
    expect(run(V("remove: B removes C on capB")).verdict).toBe("SEAT_REFUSED:not_host");
    // MUTATION: the cap not checked — a modified app presents another cap for the host seat.
    expect(run(V("remove: B removes C on capA")).verdict).toBe("SEAT_REFUSED:seat");
    expect(run(V("remove: A removes itself on capA")).verdict).toBe(
      "VALIDATION_FAILED:target_seat_id",
    );
    // A ring is not removed (cancelling a ring is not this op).
    expect(run(V("remove: A removes D on capA")).verdict).toBe("CONFLICT:target_not_joined");
    expect(snapshot()).toBe(before);
  });

  it("a call with another host, or none, lets nobody else remove", () => {
    hosted("create: A escalates on capA with B the host, ringing B and C");
    expect(run(V("remove: A removes C on capA")).verdict).toBe("SEAT_REFUSED:not_host");
    db.exec("DELETE FROM group_calls; DELETE FROM group_call_seats;");
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
    run(V("join: C on capC"));
    expect(call()!.host_seat_id).toBeNull();
    // MUTATION: the creator taken as the host when none is named.
    expect(run(V("remove: A removes C on capA")).verdict).toBe("SEAT_REFUSED:not_host");
  });

  it("a removed seat's secret cannot take it again", () => {
    hosted();
    run(V("remove: A removes C on capA"));
    // MUTATION: the seat marked SILENT — the removed phone takes its seat back with its secret.
    expect(run(V("join: C on capC2 after 30 s")).verdict).toBe("CONFLICT:seat_gone");
    expect(seat(SEAT.C)).toMatchObject({ state: "gone", removed: 1 });
  });

  it("removing one of two joined with nobody ringing ends the call", () => {
    hosted();
    run(V("decline: D on capD"));
    run(V("leave: B on capB"));
    expect(call()!.ended_s).toBeNull();
    run(V("remove: A removes C on capA"));
    // MUTATION: the end rule skipped — the host sits alone in a call.
    expect(call()).toMatchObject({ ended_s: NOW + 8, end_reason: "EMPTY" });
  });
});

describe("the reaper", () => {
  it("a ring past 30 s is MISSED, and a call nobody answered ends UNANSWERED", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    db.prepare(`UPDATE group_call_seats SET last_beat_s = ? WHERE seat_id = ?`).run(
      NOW + 35,
      SEAT.A,
    );
    run(V("reap at +40 s"));
    expect(seat(SEAT.B)).toMatchObject({ state: "gone", left_reason: "MISSED" });
    // MUTATION: EMPTY for a call no added seat ever joined.
    expect(call()).toMatchObject({ ended_s: NOW + 40, end_reason: "UNANSWERED", version: 2 });
    expect(seat(SEAT.A)).toMatchObject({ state: "gone", left_reason: "ENDED" });
  });

  it("a joined seat silent for 90 s is SILENT", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
    run(V("join: C on capC"));
    run(V("reap at +100 s"));
    // MUTATION: the last beat ignored (the join's time used) — or the silent
    // window counted from the ring.
    expect(seats().map(s => s.left_reason)).toEqual(["SILENT", "SILENT", "SILENT"]);
    expect(call()).toMatchObject({ end_reason: "EMPTY" });
  });

  it("a call live for 12 hours is SWEPT, and an ended call is deleted after 10 minutes", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
    run(V("join: C on capC"));
    db.prepare(`UPDATE group_call_seats SET last_beat_s = ?`).run(NOW + 12 * 3600);
    run(V("reap at +12 h 1 s"));
    expect(call()).toMatchObject({ end_reason: "SWEPT", ended_s: NOW + 12 * 3600 + 1 });
    expect(seats().every(s => s.state === "gone" && s.left_reason === "ENDED")).toBe(true);
    run(V("reap at +12 h 11 min"));
    // MUTATION: ended calls kept — a history of who called when, on the server.
    expect(call()).toBeUndefined();
    expect(seats()).toEqual([]);
  });

  it("prunes the call caps' stamps past their windows, and nothing else", () => {
    const minute = Math.floor((NOW * 1000) / 60000) * 60000;
    const stamp = (key: string, at: number) =>
      db
        .prepare(`INSERT INTO user_lookups (caller_user_id, looked_up_at) VALUES (?, ?)`)
        .run(key, at);
    stamp(`ccap:${CAP.A}`, minute - 2 * 3600_000);
    stamp(`ccap:${CAP.B}`, minute);
    stamp(`ccapmint:u:d`, minute - 2 * 86400_000);
    stamp(`ccapmint:u:d2`, minute - 3600_000);
    stamp(`dep:${"d".repeat(32)}`, minute - 2 * 86400_000);
    run(V("reap at +40 s"));
    expect(
      all(`SELECT caller_user_id FROM user_lookups ORDER BY caller_user_id`).map(
        r => r.caller_user_id,
      ),
    ).toEqual([`ccap:${CAP.B}`, "ccapmint:u:d2", `dep:${"d".repeat(32)}`]);
  });
});

describe("the cap's ops budget", () => {
  it("600 ops an hour per cap; past it the op is refused, changes nothing and is not stamped", () => {
    run(V("create: A escalates on capA, ringing B and C"));
    run(V("join: B on capB"));
    const minute = Math.floor(((NOW + 7) * 1000) / 60000) * 60000;
    const count = () =>
      Number(
        one(`SELECT COUNT(*) AS n FROM user_lookups WHERE caller_user_id = ?`, `ccap:${CAP.B}`)!.n,
      );
    // The create and the join each stamped their cap once.
    expect(count()).toBe(1);
    const insert = db.prepare(
      `INSERT INTO user_lookups (caller_user_id, looked_up_at) VALUES (?, ?)`,
    );
    for (let i = 0; i < 599; i++) insert.run(`ccap:${CAP.B}`, minute);
    const before = snapshot();
    expect(run(V("heartbeat: B on capB")).verdict).toBe("RATE_LIMITED:call_cap_ops_budget");
    expect(snapshot()).toBe(before);
    expect(count()).toBe(600);
    // MUTATION: the budget counted across caps — one busy cap starves another.
    expect(run(V("heartbeat: B on capC")).verdict).toBe("SEAT_REFUSED:seat");
  });
});
