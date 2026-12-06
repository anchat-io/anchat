/**
 * The mutes a joining device is told, EXECUTED.
 *
 * space-join answers every moderator's decision on record in the Space
 * (`oramahost.SpaceMutesOf`). The Go tests hold what the function does with
 * what the host answers; text cannot show that every column the statement
 * names exists on the SERVER schema, nor which rows it returns for a Space
 * with two decisions, another Space's, or none. This runs the exact statement
 * the code sends — written to tests/vectors/space-mutes-ops.json by
 * serverless/oramahost/spaces_sfu_test.go, which fails when the code stops
 * producing it — against db/schema.server.sql, the schema the namespace's
 * functions read.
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
const VECTORS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "space-mutes-ops.json"), "utf8"),
) as Vector[];
// [0] the microphone list; [1] the camera list, [2] one person's
// camera decision, [3] the camera decision's write.
const MUTES = VECTORS[0];
const VIDEO_MUTES = VECTORS[1];
const VIDEO_MUTED = VECTORS[2];
const VIDEO_MUTE_OP = VECTORS[3];

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function mute(space: string, user: string, muted: 0 | 1, at: string): void {
  db.prepare(
    `INSERT INTO space_mutes (space_id, user_id, muted, changed_at, by_user_id) VALUES (?, ?, ?, ?, 'host')`,
  ).run(space, user, muted, at);
}
const mutesOf = (space: string) =>
  db.prepare(MUTES.sql).all(space) as Array<Record<string, unknown>>;

describe("the mutes a joining device is told (SpaceMutesOf)", () => {
  it("prepares and runs against the server schema, and answers the four columns the device stores", () => {
    mute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z");

    // MUTATION: a column the server schema does not have (a typo, a column
    // that exists only on the device) makes the statement throw here.
    expect(mutesOf("sp1")).toEqual([
      { user_id: "dan", muted: 1, changed_at: "2026-10-28T10:00:00.000Z", by_user_id: "host" },
    ]);
  });

  it("returns every decision on record for the Space, a lifted mute included, oldest first", () => {
    // Inserted newest first, so only the statement's ORDER BY sorts them.
    mute("sp1", "eve", 0, "2026-10-28T10:05:00.000Z");
    mute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z");

    // MUTATION: without the ORDER BY the rows come back as inserted; a filter
    // on muted = 1 drops eve's lifted decision, and a device that holds an
    // older mute of hers keeps it.
    expect(mutesOf("sp1").map(r => `${String(r.user_id)}:${String(r.muted)}`)).toEqual([
      "dan:1",
      "eve:0",
    ]);
  });

  it("returns nothing of another Space's", () => {
    mute("sp2", "dan", 1, "2026-10-28T10:00:00.000Z");

    // MUTATION: without the space_id predicate a Space shows the mutes of every other.
    expect(mutesOf("sp1")).toEqual([]);
  });

  it("returns no rows for a Space nobody is muted in", () => {
    // The host answers this as `null`; the function turns it into an empty
    // list (serverless/oramahost TestSpaceMutesOf_noDecisionOnRecord…).
    expect(mutesOf("sp1")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The camera decision's statements, executed.
// ---------------------------------------------------------------------------

const videoMute = (space: string, user: string, muted: 0 | 1, at: string) =>
  db
    .prepare(
      `INSERT INTO space_video_mutes (space_id, user_id, muted, changed_at, by_user_id) VALUES (?, ?, ?, ?, 'host')`,
    )
    .run(space, user, muted, at);
const videoMutesOf = (space: string) =>
  db.prepare(VIDEO_MUTES.sql).all(space) as Array<Record<string, unknown>>;
/** The write, as the code sends it, for (space, user, muted, at, by). */
const writeVideoMute = (space: string, user: string, muted: 0 | 1, at: string, by = "host") =>
  db.prepare(VIDEO_MUTE_OP.sql).run(space, user, muted, at, by);
const decisionOn = (space: string, user: string) =>
  db.prepare(VIDEO_MUTED.sql).all(space, user) as Array<Record<string, unknown>>;
const row = (space: string, user: string) =>
  db
    .prepare(
      `SELECT muted, changed_at, by_user_id FROM space_video_mutes WHERE space_id = ? AND user_id = ?`,
    )
    .get(space, user) as Record<string, unknown> | undefined;

describe("the camera decisions a joining device is told (SpaceVideoMutesOf)", () => {
  it("prepares and runs against the server schema, and answers the four columns the device stores", () => {
    videoMute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z");

    // MUTATION: a column the server schema does not have makes the statement throw here.
    expect(videoMutesOf("sp1")).toEqual([
      { user_id: "dan", muted: 1, changed_at: "2026-10-28T10:00:00.000Z", by_user_id: "host" },
    ]);
  });

  it("returns every decision for the Space, a lifted one included, oldest first, and no other Space's", () => {
    videoMute("sp1", "eve", 0, "2026-10-28T10:05:00.000Z");
    videoMute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z");
    videoMute("sp2", "fay", 1, "2026-10-28T10:01:00.000Z");

    // MUTATION: no ORDER BY, a filter on muted = 1, or no space_id predicate.
    expect(videoMutesOf("sp1").map(r => `${String(r.user_id)}:${String(r.muted)}`)).toEqual([
      "dan:1",
      "eve:0",
    ]);
  });

  it("is not the microphone's table: a mute is not a camera decision", () => {
    mute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z");

    // MUTATION: the camera list read from space_mutes.
    expect(videoMutesOf("sp1")).toEqual([]);
    expect(decisionOn("sp1", "dan")).toEqual([]);
  });

  it("reads one person's decision, and nothing for a person with none", () => {
    videoMute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z");
    expect(decisionOn("sp1", "dan")).toEqual([{ muted: 1 }]);
    expect(decisionOn("sp1", "eve")).toEqual([]);
    expect(decisionOn("sp2", "dan")).toEqual([]);
  });
});

describe("the camera decision's write (SpaceVideoMuteOp)", () => {
  it("records a first decision, and the newest wins over an older one", () => {
    writeVideoMute("sp1", "dan", 1, "2026-10-28T10:00:00.000Z", "alice");
    expect(row("sp1", "dan")).toEqual({
      muted: 1,
      changed_at: "2026-10-28T10:00:00.000Z",
      by_user_id: "alice",
    });

    // A decision made BEFORE the one on record, landing after it, changes nothing.
    const older = writeVideoMute("sp1", "dan", 0, "2026-10-28T09:59:00.000Z", "bob");
    // MUTATION: no `excluded.changed_at > …` — the replayed older decision lifts a newer one.
    expect(Number(older.changes)).toBe(0);
    expect(row("sp1", "dan")?.muted).toBe(1);
  });

  it("changes a person's decision at most once a second", () => {
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    // On record just now: a change is refused (rate limit)...
    writeVideoMute("sp1", "dan", 1, iso(now - 100));
    const tooSoon = writeVideoMute("sp1", "dan", 0, iso(now));
    // MUTATION: the pacing dropped — every flip is announced to every member.
    expect(Number(tooSoon.changes)).toBe(0);
    expect(row("sp1", "dan")?.muted).toBe(1);

    // ...and one made after more than a second is taken.
    writeVideoMute("sp1", "eve", 1, iso(now - 5000));
    const later = writeVideoMute("sp1", "eve", 0, iso(now));
    expect(Number(later.changes)).toBe(1);
    expect(row("sp1", "eve")?.muted).toBe(0);
  });

  it("is paced apart from the microphone: a mute just made does not hold a camera change back", () => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO space_mutes (space_id, user_id, muted, changed_at, by_user_id) VALUES ('sp1', 'dan', 1, ?, 'host')`,
    ).run(new Date(now - 100).toISOString());
    // MUTATION: the camera write conflicts on / paces by space_mutes.
    const taken = writeVideoMute("sp1", "dan", 1, new Date(now).toISOString());
    expect(Number(taken.changes)).toBe(1);
    expect(row("sp1", "dan")?.muted).toBe(1);
  });
});
