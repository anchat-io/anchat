/**
 * The payloads that hand a device a member's row carry the Ghost Trail flag,
 * EXECUTED.
 *
 * `oramahost.ParticipantJSON` (every participant event) and
 * `oramahost.CurrentParticipantsJSON` (the admission snapshot a new member is
 * handed) are SQL expressions a commit evaluates over the rows it writes. The
 * expressions, written to tests/vectors/participant-payload-ops.json by
 * wakesql_test.go (which fails when they change), run here against a real SQLite
 * with db/schema.server.sql: whether `ghost_trail_exempt` reaches a device is
 * decided by them and nothing else.
 *
 * RULE FOR THIS FILE: every case traces to that. The flag a payload states is the
 * one the member's row holds, for the member it names and no one else; a member
 * who left, or whose request is still pending, is not in an admission snapshot.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Vector {
  name: string;
  sql: string;
  args: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "participant-payload-ops.json"), "utf8"),
    ) as Vector[]
  ).map(v => [v.name, v]),
);

let db: DatabaseSync;

const member = (
  user: string,
  over: { ghost?: number; left?: boolean; pendingRequest?: boolean; conv?: string } = {},
) =>
  db
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status,
          requested_by, ghost_trail_exempt, server_seq)
       VALUES (?, ?, ?, 'MEMBER', 't', ?, ?, ?, ?, 5)`,
    )
    .run(
      `${over.conv ?? "conv-1"}:${user}`,
      over.conv ?? "conv-1",
      user,
      over.left ? "t2" : null,
      over.pendingRequest ? "PENDING" : "ACCEPTED",
      over.pendingRequest ? user : null,
      over.ghost ?? 0,
    );

const payload = (name: string, ...args: unknown[]) => {
  const row = db.prepare(VECTORS[name].sql).get(...(args as never[])) as { payload: string };
  return JSON.parse(row.payload);
};

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
     VALUES ('conv-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE')`,
  ).run();
  member("user-1");
  member("user-2", { ghost: 1 }); // lifted Ghost Trail in conv-1
  member("user-3");
});
afterEach(() => db.close());

describe("a participant event states the member's flag", () => {
  it("1 for the member who lifted Ghost Trail here, 0 for one who did not", () => {
    // MUTATION: the key dropped from ParticipantJSON - a device that learns the
    // member from the event stores 'not said' and keeps hiding them.
    expect(payload("participant row", "conv-1", "user-2").ghost_trail_exempt).toBe(1);
    expect(payload("participant row", "conv-1", "user-3").ghost_trail_exempt).toBe(0);
  });

  it("is the flag of THIS conversation's row", () => {
    db.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
       VALUES ('conv-2', 'GROUP', 'user-1', 't', 't', 'ACTIVE')`,
    ).run();
    member("user-2", { conv: "conv-2" }); // the same person, nothing lifted there

    expect(payload("participant row", "conv-2", "user-2").ghost_trail_exempt).toBe(0);
  });
});

describe("a participant event serves a member's row to everyone else", () => {
  beforeEach(() => {
    // user-2's own cursor stands further than the one its reads published (it read
    // on while hidden), and its own state is all set.
    db.exec(`UPDATE conversation_participants
                SET last_read_message_id = 'm-9', last_read_seq = 90,
                    published_read_message_id = 'm-4', published_read_seq = 40,
                    last_read_at = '2026-11-01T10:00:00.000Z',
                    last_seen_reaction_at = '2026-11-01T10:01:00.000Z',
                    last_seen_mention_at = '2026-11-01T10:02:00.000Z',
                    notifications_enabled = 0
              WHERE user_id = 'user-2'`);
  });

  it("with the published cursor, never the own one", () => {
    const row = payload("participant row", "conv-1", "user-2");

    // MUTATION: the own cursor's columns in place of the published ones - the
    // position read while hidden goes out with the next membership event.
    expect({ id: row.last_read_message_id, seq: row.last_read_seq }).toEqual({
      id: "m-4",
      seq: 40,
    });
  });

  it("with none of the member's own state", () => {
    const row = payload("participant row", "conv-1", "user-2");

    // MUTATION: a removed key put back - the seen watermarks, the read time or
    // the mute reach every member.
    for (const key of [
      "last_read_at",
      "last_seen_reaction_at",
      "last_seen_mention_at",
      "notifications_enabled",
    ]) {
      expect(row).not.toHaveProperty(key);
    }
  });
});

describe("an admission snapshot states every current member's flag", () => {
  const byUser = (members: Record<string, unknown>[]) =>
    Object.fromEntries(members.map(m => [m.user_id as string, m.ghost_trail_exempt]));

  it("tells the new member who lifted Ghost Trail before they were in", () => {
    const members = payload("admitted participants", "conv-1");

    // MUTATION: the key dropped from CurrentParticipantsJSON - the member
    // admitted after the grant never learns it (the ticket's new-member case).
    expect(byUser(members)).toEqual({ "user-1": 0, "user-2": 1, "user-3": 0 });
  });

  it("lists neither a member who left nor a request still pending, whatever their flag", () => {
    member("user-4", { ghost: 1, left: true });
    member("user-5", { ghost: 1, pendingRequest: true });

    expect(Object.keys(byUser(payload("admitted participants", "conv-1"))).sort()).toEqual([
      "user-1",
      "user-2",
      "user-3",
    ]);
  });

  it("names its keys as the apply reads them", () => {
    const [first] = payload("admitted participants", "conv-1");

    expect(Object.keys(first).sort()).toEqual([
      "acceptance_status",
      "conversation_id",
      "ghost_trail_exempt",
      "invited_by",
      "joined_at",
      "left_at",
      "participant_id",
      "requested_by",
      "role",
      "user_id",
    ]);
  });
});
