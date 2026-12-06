/**
 * The Space seats of a removed device, EXECUTED.
 *
 * Removing a device frees the seats it holds in a live Space in the same
 * action (oramahost.FreeRevokedSeats, through FinishRoster), and a device
 * recorded as removed takes no seat (space-join's INSERT). The Go tests hold
 * the shape of each; text cannot show which rows a SELECT returns among a
 * user's devices, another user's seat of the same device id, a seat already
 * left and a Space that ended, nor that an upsert does not revive a removed
 * device's old seat. This runs the exact statements the functions send —
 * written to tests/vectors/revoked-seats-ops.json by
 * serverless/oramahost/spaces_revoked_vector_test.go and to
 * tests/vectors/space-join-ops.json by serverless/space-join/revoked_test.go,
 * which fail when the code stops producing them — against db/schema.server.sql.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Vector {
  kind: "query" | "exec";
  sql: string;
  args: Array<string | number | null>;
}
const load = (file: string): Vector =>
  (JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as Vector[])[0];
const SEATS = load("revoked-seats-ops.json");
const JOIN = load("space-join-ops.json");

const T = "2026-10-28T10:00:00.000Z";
// Long past on any clock: the join revives a seat left more than 2 s ago.
const LEFT = "2026-01-01T00:00:00.000Z";

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

/** The Spaces' conversation ids sort OPPOSITE to their space ids (spaces
 *  holds a unique index on conversation_id), so a plan that walks that index
 *  cannot return the expected order without the statement's ORDER BY. */
const CONVERSATION: Record<string, string> = {
  "sp-ended": "conv-3",
  "sp-live": "conv-2",
  "sp-live-2": "conv-1",
};
function space(id: string, ended = false): void {
  db.prepare(
    `INSERT INTO spaces (space_id, conversation_id, host_user_id, host_tier, max_participants,
                         started_at, ended_at, end_reason)
     VALUES (?, ?, 'host', 'VIP', 4, ?, ?, ?)`,
  ).run(id, CONVERSATION[id] ?? `conv-${id}`, T, ended ? T : null, ended ? "HOST" : null);
}
function seat(spaceId: string, key: string, user: string, device: string, left = false): void {
  db.prepare(
    `INSERT INTO space_participants (space_id, seat_key, user_id, device_id, joined_at, last_seen_at, left_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(spaceId, key, user, device, T, T, left ? LEFT : null);
}
function removed(user: string, device: string): void {
  db.prepare(`INSERT INTO revoked_devices (user_id, device_id, revoked_at) VALUES (?, ?, ?)`).run(
    user,
    device,
    T,
  );
}
const seatsOf = (user: string) =>
  (
    db.prepare(SEATS.sql).all(...(user === "U" ? SEATS.args : [user])) as Array<{
      space_id: string;
      seat_key: string;
    }>
  ).map(r => `${r.space_id}/${r.seat_key}`);

describe("the seats of a removed device (FreeRevokedSeats)", () => {
  it("returns the removed device's live seat and not its account's other device", () => {
    space("sp-live");
    seat("sp-live", "k-A", "U", "dA");
    seat("sp-live", "k-B", "U", "dB");
    removed("U", "dB");

    // MUTATION: without the revoked_devices predicate, k-A comes back too and
    // the staying device is freed with the removed one.
    expect(seatsOf("U")).toEqual(["sp-live/k-B"]);
  });

  it("does not return another user's seat held from a device with the same id", () => {
    space("sp-live");
    seat("sp-live", "k-B", "U", "dB");
    seat("sp-live", "k-V", "V", "dB");
    removed("U", "dB");

    // MUTATION: matching the device id alone (not the user as well) returns
    // V's seat, and V is freed from a Space for a device U removed.
    expect(seatsOf("U")).toEqual(["sp-live/k-B"]);
    expect(seatsOf("V")).toEqual([]);
  });

  it("returns nothing for a seat the device already left", () => {
    space("sp-live");
    seat("sp-live", "k-B", "U", "dB", true);
    removed("U", "dB");

    // MUTATION: without `left_at IS NULL`, a freed seat is freed again.
    expect(seatsOf("U")).toEqual([]);
  });

  it("returns nothing for a seat in a Space that ended", () => {
    space("sp-ended", true);
    seat("sp-ended", "k-B", "U", "dB");
    removed("U", "dB");

    // MUTATION: without `s.ended_at IS NULL`, an ended Space is written to.
    expect(seatsOf("U")).toEqual([]);
  });

  it("returns only the live seats among all of those, ordered by Space and seat, whatever the order they were taken in", () => {
    space("sp-live");
    space("sp-live-2");
    space("sp-ended", true);
    // Inserted out of order, so only the statement's ORDER BY can sort them.
    seat("sp-live-2", "k-B2", "U", "dB");
    seat("sp-live", "k-C", "U", "dC");
    seat("sp-live", "k-A", "U", "dA");
    seat("sp-live", "k-V", "V", "dB");
    seat("sp-live", "k-B", "U", "dB");
    seat("sp-ended", "k-B3", "U", "dB");
    removed("U", "dC");
    removed("U", "dB");

    // MUTATION: without the ORDER BY the rows come back in the order they were
    // inserted (sp-live-2 first, then k-C before k-B).
    expect(seatsOf("U")).toEqual(["sp-live/k-B", "sp-live/k-C", "sp-live-2/k-B2"]);
  });

  it("returns nothing for a user none of whose devices is removed", () => {
    space("sp-live");
    seat("sp-live", "k-A", "U", "dA");

    expect(seatsOf("U")).toEqual([]);
  });
});

describe("a removed device takes no seat (space-join)", () => {
  // The vector joins as carol, from ios-carol, into sp1 (host alice, 4 seats).
  const joinSeat = () => db.prepare(JOIN.sql).run(...(JOIN.args as never[])).changes;
  const rows = () =>
    db
      .prepare(`SELECT seat_key, left_at FROM space_participants WHERE user_id = 'carol'`)
      .all() as Array<{ seat_key: string; left_at: string | null }>;

  beforeEach(() => {
    db.prepare(
      `INSERT INTO spaces (space_id, conversation_id, host_user_id, host_tier, max_participants, started_at)
       VALUES ('sp1', 'conv-sp1', 'alice', 'PREMIUM', 4, ?)`,
    ).run(T);
  });

  it("seats a device that is not removed", () => {
    expect(joinSeat()).toBe(1);
    expect(rows()).toHaveLength(1);
  });

  it("seats nothing for a device recorded as removed", () => {
    removed("carol", "ios-carol");

    // MUTATION: without the revoked_devices predicate the removed device is
    // seated after the revoke's read.
    expect(joinSeat()).toBe(0);
    expect(rows()).toEqual([]);
  });

  it("does not revive the old, freed seat of a removed device", () => {
    seat("sp1", "k-mine", "carol", "ios-carol", true);
    removed("carol", "ios-carol");

    // MUTATION: the predicate below the upsert instead of on the INSERT's
    // SELECT revives the seat (left_at back to NULL).
    expect(joinSeat()).toBe(0);
    expect(rows()).toEqual([{ seat_key: "k-mine", left_at: LEFT }]);
  });

  it("revives the old, freed seat of a device that is not removed", () => {
    // The control of the case above: the same state without the removal does
    // revive the seat, so the refusal there is the predicate's.
    seat("sp1", "k-mine", "carol", "ios-carol", true);

    expect(joinSeat()).toBe(1);
    expect(rows()).toEqual([{ seat_key: "k-mine", left_at: null }]);
  });

  it("is not stopped by another user's removed device of the same id", () => {
    removed("dave", "ios-carol");

    // MUTATION: matching the device id alone refuses carol for dave's removal.
    expect(joinSeat()).toBe(1);
  });

  it("is not stopped by another device of the same user being removed", () => {
    removed("carol", "ios-other");

    // MUTATION: matching the user alone refuses every device of a user who
    // removed one.
    expect(joinSeat()).toBe(1);
  });
});
