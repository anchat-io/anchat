/**
 * Who a call's frame reaches, EXECUTED.
 *
 * signaling-relay delivers each frame to each CURRENT party's own inbox, read
 * when the frame is sent (`oh.CallPartiesOf`): a Space's members holding a seat while it is
 * live and they are still accepted members of its GROUP. A 1:1 call
 * and a group call (anonymous seats) name no party on the server: their
 * frames go through each pair's doors (mailbox.relay), never here. The read also names
 * the sender's standing: a party, a former party (told apart), never one. The
 * Go tests hold that oramahost sends this statement
 * (tests/vectors/call-parties-ops.json); these run it on a real SQLite with
 * db/schema.server.sql, state by state.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const ops = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "call-parties-ops.json"), "utf8"),
) as Array<{ name: string; sql: string }>;
const PARTIES = ops.find(o => o.name === "parties")!.sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function conv(id: string, type: "DIRECT" | "GROUP" | "CHANNEL"): void {
  db.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
     VALUES (?, ?, 'x', 't', 't', 'ACTIVE')`,
  ).run(id, type);
}
function member(c: string, u: string, status: string | null = "ACCEPTED", left = false): void {
  db.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, left_at)
     VALUES (?, ?, ?, ?, 't', ?)`,
  ).run(`${c}:${u}`, c, u, status, left ? "t" : null);
}
const FUTURE = "2999-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";
function space(id: string, group: string, host: string, endsAt: string | null = FUTURE): void {
  db.prepare(
    `INSERT INTO spaces (space_id, conversation_id, host_user_id, host_tier, started_at, ends_at)
     VALUES (?, ?, ?, 'PREMIUM', 't', ?)`,
  ).run(id, group, host, endsAt);
}
function seat(
  spaceId: string,
  user: string,
  device = `${user}-phone`,
  state: "held" | "left" | "kicked" = "held",
): void {
  db.prepare(
    `INSERT INTO space_participants (space_id, seat_key, user_id, device_id, joined_at, last_seen_at, left_at, kicked_at)
     VALUES (?, ?, ?, ?, 't', 't', ?, ?)`,
  ).run(
    spaceId,
    `k-${user}-${device}`,
    user,
    device,
    state === "held" ? null : "t",
    state === "kicked" ? "t" : null,
  );
}

type Standing = "party" | "former" | "none";
/** What the relay reads for `caller`: its standing, and whom its frame reaches. */
function read(callId: string, caller: string): { standing: Standing; to: string[] } {
  const rows = db.prepare(PARTIES).all(callId, caller) as Array<{
    user_id: string;
    current: number;
  }>;
  // The caller is in the answer once at most: a party (current) or a former
  // one, never both — CallPartiesOf reads the last of two as the answer.
  const owns = rows.filter(r => r.user_id === caller);
  expect(owns.length).toBeLessThanOrEqual(1);
  const own = owns[0];
  const standing: Standing = !own ? "none" : own.current === 1 ? "party" : "former";
  // As CallPartiesOf: only a party's frame goes anywhere.
  const to =
    standing === "party"
      ? rows
          .filter(r => r.current === 1 && r.user_id !== caller)
          .map(r => r.user_id)
          .sort()
      : [];
  return { standing, to };
}

describe("a Space", () => {
  beforeEach(() => {
    conv("g", "GROUP");
    for (const u of ["H", "B", "C", "N"]) member("g", u);
  });

  it("live: a seated member's frames reach every other seated member, once each", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "B");
    seat("s1", "B", "B-tablet"); // a second device of one account is one recipient
    seat("s1", "C");
    expect(read("s1", "B")).toEqual({ standing: "party", to: ["C", "H"] });
    expect(read("s1", "H")).toEqual({ standing: "party", to: ["B", "C"] });
  });

  it("a member who never took a seat is no party and hears nothing", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "B");
    // MUTATION: the group's members as parties — every member
    // outside the room receives its frames.
    expect(read("s1", "N")).toEqual({ standing: "none", to: [] });
    expect(read("s1", "H").to).not.toContain("N");
  });

  it("a seat left: the person is a former party and is no longer reached", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "B", "B-phone", "left");
    seat("s1", "C");
    // MUTATION: without `left_at IS NULL` a seat freed (left, silent, a removed
    // device's) is still delivered to.
    expect(read("s1", "B")).toEqual({ standing: "former", to: [] });
    expect(read("s1", "H").to).toEqual(["C"]);
  });

  it("one device's seat left while another of theirs holds one: still a party", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "B", "B-phone", "left");
    seat("s1", "B", "B-tablet");
    expect(read("s1", "B")).toEqual({ standing: "party", to: ["H"] });
  });

  it("kicked: a former party, reached by nothing", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "B", "B-phone", "kicked");
    expect(read("s1", "B")).toEqual({ standing: "former", to: [] });
    expect(read("s1", "H").to).toEqual([]);
  });

  it("a seat whose owner left or was removed from the group stops at the membership, before the seat is freed", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "R");
    member("g", "R", "ACCEPTED", true); // removed: participant-remove's commit
    // MUTATION: without the membership condition the removed member hears the
    // room until space-reap frees the seat.
    expect(read("s1", "R")).toEqual({ standing: "former", to: [] });
    expect(read("s1", "H").to).toEqual([]);
  });

  it("a pending or declined member holding a seat is no party", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    member("g", "P", "PENDING");
    member("g", "D", "DECLINED");
    seat("s1", "P");
    seat("s1", "D");
    for (const u of ["P", "D"]) expect(read("s1", u)).toEqual({ standing: "former", to: [] });
    expect(read("s1", "H").to).toEqual([]);
  });

  it("a legacy membership row with no acceptance status is a member", () => {
    member("g", "L", null);
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "L");
    expect(read("s1", "L")).toEqual({ standing: "party", to: ["H"] });
  });

  it("ended, or past its time limit before space-reap ends it: nobody", () => {
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "B");
    db.prepare(`UPDATE spaces SET ended_at = 't' WHERE space_id = 's1'`).run();
    // MUTATION: without the live condition an ended Space delivers to the
    // seats its end did not free.
    expect(read("s1", "H")).toEqual({ standing: "former", to: [] });
    expect(read("s1", "B")).toEqual({ standing: "former", to: [] });

    space("s2", "g", "H", PAST);
    seat("s2", "H");
    seat("s2", "B");
    expect(read("s2", "B")).toEqual({ standing: "former", to: [] });
  });

  it("a Space with no time limit stays live", () => {
    space("s1", "g", "H", null);
    seat("s1", "H");
    seat("s1", "B");
    expect(read("s1", "B")).toEqual({ standing: "party", to: ["H"] });
  });

  it("only in a GROUP", () => {
    conv("ch", "CHANNEL");
    member("ch", "H");
    member("ch", "B");
    space("s1", "ch", "H");
    seat("s1", "H");
    seat("s1", "B");
    // MUTATION: without the GROUP condition any conversation a Space row names
    // opens it (space-join admits by GroupRole, GROUP only).
    expect(read("s1", "H")).toEqual({ standing: "none", to: [] });
  });

  it("its own group's: a member of another group seated by id is nobody", () => {
    conv("g2", "GROUP");
    member("g2", "X");
    space("s1", "g", "H");
    seat("s1", "H");
    seat("s1", "X");
    // MUTATION: without the conversation in the membership check, a member of
    // ANY group holding a seat row is a party.
    expect(read("s1", "X")).toEqual({ standing: "former", to: [] });
    expect(read("s1", "H").to).toEqual([]);
  });
});
