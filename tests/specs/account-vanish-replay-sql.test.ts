/**
 * What a member who joins a public group after a vanish reads of the vanished
 * account — account-vanish's statements, EXECUTED.
 *
 * A public group's new member reads its conversation topic from the start, and
 * each `message.new` / `message.edited` there carries the whole sealed message.
 * The vanish blanked the `messages` rows and told the members of that moment
 * (`account.purged` on their feeds), and left the bodies in the events log for
 * its 7 days: a member who joined later was handed them, and opened them.
 *
 * The statements `serverless/account-vanish` commits for this are written, in
 * the commit's order, to tests/vectors/account-vanish-replay-ops.json by its Go
 * test (TestVanish_bug1552_vector), which fails when the code stops producing
 * them. They run here, in that order, against a real SQLite with
 * db/schema.server.sql, and the page `sync.deltas` serves a newcomer is read the
 * way it reads it.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Op {
  sql: string;
  args: unknown[];
}
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "account-vanish-replay-ops.json"), "utf8"),
) as Op[];
/** The account that vanishes, and when, as the vector names them. */
const V = "user-1";
const VANISH_AT = "2026-09-16T10:00:00.000Z";

let db: DatabaseSync;
const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...(args as never[]));
const all = (sql: string, ...args: unknown[]) =>
  db.prepare(sql).all(...(args as never[])) as Record<string, unknown>[];

function member(conv: string, who: string, opts: { request?: boolean } = {}): void {
  run(
    `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public)
     VALUES (?, 'GROUP', 'x', 't', 't', 1)`,
    conv,
  );
  run(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at,
                                            requested_by, ever_member)
     VALUES (?, ?, ?, ?, 't', ?, ?)`,
    `${conv}:${who}`,
    conv,
    who,
    opts.request ? "PENDING" : "ACCEPTED",
    opts.request ? who : null,
    opts.request ? 0 : 1,
  );
}
/** A message, its row and its `message.new` on the conversation's topic. */
function message(conv: string, id: string, sender: string, seq: number): void {
  run(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, metadata, sent_at,
                           server_seq, created_seq)
     VALUES (?, ?, ?, ?, '{"attachments":[{"key":"FILEKEY"}]}', 't', ?, ?)`,
    id,
    conv,
    sender,
    `BODY-${sender}`,
    seq,
    seq,
  );
  event(conv, seq, "message.new", id, sender);
  run(
    `INSERT INTO event_seq (topic, next_seq) VALUES (?, ?)
     ON CONFLICT(topic) DO UPDATE SET next_seq = MAX(next_seq, excluded.next_seq)`,
    `conversation/${conv}`,
    seq,
  );
}
function event(conv: string, seq: number, type: string, id: string, sender: string): void {
  run(
    `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES (?, ?, ?, ?, 1)`,
    `conversation/${conv}`,
    seq,
    type,
    JSON.stringify({
      message_id: id,
      conversation_id: conv,
      sender_id: sender,
      encrypted_content: `BODY-${sender}-${seq}`,
      metadata: '{"attachments":[{"key":"FILEKEY"}]}',
      created_seq: seq,
      sent_at: "2026-09-15T10:00:00.000Z",
      server_seq: seq,
      deleted_at: null,
      server_timestamp: 1,
    }),
  );
}
function vanish(): void {
  const key = OPS[0].args[0] as string;
  run(
    `INSERT INTO idempotency_log (key, op, request_digest, applied, server_seq, answer, created_at)
     VALUES (?, 'account.vanish', 'd', 1, 1, '{}', 0)`,
    key,
  );
  for (const op of OPS) run(op.sql, ...op.args);
}
/** The page sync.deltas serves a reader of `conv` from 0. */
const pageFromZero = (conv: string) =>
  all(
    `SELECT seq, type, data FROM events WHERE topic = ? AND seq > 0 ORDER BY seq ASC`,
    `conversation/${conv}`,
  ).map(e => ({
    seq: e.seq as number,
    type: String(e.type),
    data: JSON.parse(String(e.data)) as Record<string, unknown>,
  }));

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  for (const id of [V, "MATE"]) {
    run(
      `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES (?, ?, 1, 't', 't')`,
      id,
      id.toLowerCase(),
    );
  }
  // A public group and one of its rooms, the account a member of both.
  member("g-1", V);
  member("g-1", "MATE");
  member("r-1", V);
  member("r-1", "MATE");
  message("g-1", "m-v", V, 3);
  event("g-1", 4, "message.edited", "m-v", V);
  message("g-1", "m-m", "MATE", 5);
  message("r-1", "m-vr", V, 2);
  // A group it only asked to join: its members are told nothing.
  member("g-2", "MATE");
  member("g-2", V, { request: true });
  message("g-2", "m-g2", "MATE", 7);
  run(
    `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id)
     VALUES ('a-v', 'm-v', 'IMAGE', 'file-v'), ('a-m', 'm-m', 'IMAGE', 'file-m')`,
  );
  run(
    `INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at) VALUES
       ('pin-of-v', 'g-1', 'm-v', 'MATE', 't'),
       ('pin-by-v', 'g-1', 'm-m', ?, 't')`,
    V,
  );
});
afterEach(() => db.close());

describe("a member who joins after the vanish", () => {
  it("is served no body of the vanished account's, in the group or its room", () => {
    vanish();
    for (const conv of ["g-1", "r-1"]) {
      const page = pageFromZero(conv);
      // MUTATION: the erase dropped - the body (and its file key) is served to the joiner.
      expect(JSON.stringify(page)).not.toContain(`BODY-${V}`);
      expect(JSON.stringify(page.filter(e => e.data.sender_id === V))).not.toContain("FILEKEY");
      for (const e of page.filter(e => e.type.startsWith("message.") && e.data.sender_id === V)) {
        expect(e.data).toMatchObject({
          encrypted_content: "",
          metadata: null,
          deleted_at: VANISH_AT,
        });
      }
    }
    // Every event keeps its seq and its type: the page is whole.
    expect(pageFromZero("g-1").map(e => [e.seq, e.type])).toEqual([
      [3, "message.new"],
      [4, "message.edited"],
      [5, "message.new"],
      [6, "member.purged"],
    ]);
  });

  it("is still served everyone else's", () => {
    vanish();
    // MUTATION: the sender dropped from the erase's condition - the group's whole log is blanked.
    expect(pageFromZero("g-1").find(e => e.seq === 5)?.data.encrypted_content).toBe("BODY-MATE-5");
  });

  it("reads one member.purged on each topic, after the account's events, and none where it only asked to join", () => {
    vanish();
    const purged = all(
      `SELECT topic, seq, data FROM events WHERE type = 'member.purged' ORDER BY topic`,
    ).map(r => ({ topic: r.topic, seq: r.seq, data: JSON.parse(String(r.data)) }));
    // MUTATION: the event dropped - a joiner holds no tombstone, and the account's
    // replayed reactions and rows stay on its phone.
    expect(purged.map(p => [p.topic, p.seq])).toEqual([
      ["conversation/g-1", 6],
      ["conversation/r-1", 3],
    ]);
    for (const p of purged) {
      expect(p.data).toMatchObject({
        user_id: V,
        conversation_id: String(p.topic).slice("conversation/".length),
        purged_at: VANISH_AT,
        server_seq: p.seq,
      });
    }
    // MUTATION: the request term dropped - g-2's members learn that its requester vanished.
    expect(pageFromZero("g-2").map(e => e.type)).toEqual(["message.new"]);
    // Each topic is woken.
    expect(
      all(
        `SELECT topic, kind, event_type FROM fanout_owed WHERE event_type = 'member.purged' ORDER BY topic`,
      ),
    ).toEqual([
      { topic: "conversation/g-1", kind: "wake", event_type: "member.purged" },
      { topic: "conversation/r-1", kind: "wake", event_type: "member.purged" },
    ]);
  });

  it("is served no pin of the account's messages, nor one it made", () => {
    vanish();
    // MUTATION: the pins' delete dropped - the snapshot serves them unfiltered.
    expect(all(`SELECT pin_id FROM message_pins`)).toEqual([]);
  });

  it("finds the account's files marked for the clearing job, and that job owed", () => {
    vanish();
    const key = OPS[0].args[0] as string;
    // MUTATION: the mark dropped - the files stay pinned and fetchable for good.
    expect(
      all(`SELECT attachment_id, clearing_key FROM message_attachments ORDER BY attachment_id`),
    ).toEqual([
      { attachment_id: "a-m", clearing_key: null },
      { attachment_id: "a-v", clearing_key: key },
    ]);
    expect(all(`SELECT change_key, kind, event_type FROM fanout_owed WHERE kind = 'job'`)).toEqual([
      { change_key: key, kind: "job", event_type: "storage.clear-attachments" },
    ]);
    // The marks leave with the commit.
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });
});

/** A raw event on `conv`'s topic, its data as given (the fixture moves the seq). */
function rawEvent(conv: string, seq: number, type: string, data: Record<string, unknown>): void {
  run(
    `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES (?, ?, ?, ?, 1)`,
    `conversation/${conv}`,
    seq,
    type,
    JSON.stringify({ conversation_id: conv, server_seq: seq, server_timestamp: 1, ...data }),
  );
  run(
    `UPDATE event_seq SET next_seq = MAX(next_seq, ?) WHERE topic = ?`,
    seq,
    `conversation/${conv}`,
  );
}
const at = (conv: string, seq: number) => {
  const e = all(
    `SELECT type, data FROM events WHERE topic = ? AND seq = ?`,
    `conversation/${conv}`,
    seq,
  )[0];
  return { type: String(e.type), data: JSON.parse(String(e.data)) as Record<string, unknown> };
};

// Found in review: the account's reactions and pins, and others' on its
// messages, were still served for the log's week; and a vanish told groups it
// was only invited to, or left long ago, that it existed.
describe("reactions, pins and how far the vanish reaches", () => {
  beforeEach(() => {
    rawEvent("g-1", 6, "reaction.added", {
      reaction_id: "r1",
      message_id: "m-m",
      user_id: V,
      emoji: "OWN-EMOJI",
    });
    rawEvent("g-1", 7, "reaction.added", {
      reaction_id: "r2",
      message_id: "m-v",
      user_id: "MATE",
      emoji: "E2",
    });
    rawEvent("g-1", 8, "reaction.removed", { message_id: "m-m", user_id: V, emoji: "OWN-EMOJI" });
    rawEvent("g-1", 9, "message.pinned", {
      pin_id: "p1",
      message_id: "m-v",
      pinned_by: "MATE",
      pinned_at: "t",
    });
    rawEvent("g-1", 10, "message.pinned", {
      pin_id: "p2",
      message_id: "m-m",
      pinned_by: V,
      pinned_at: "t",
    });
    rawEvent("g-1", 11, "reaction.added", {
      reaction_id: "r3",
      message_id: "m-m",
      user_id: "MATE",
      emoji: "KEEP",
    });
    rawEvent("g-1", 12, "message.pinned", {
      pin_id: "p3",
      message_id: "m-m",
      pinned_by: "MATE",
      pinned_at: "t",
    });
  });

  it("serves its reactions, and every reaction on its messages, as removals with no emoji", () => {
    vanish();
    // MUTATION: the reaction rewrite dropped - who reacted with what is served for a week.
    for (const [seq, msg, who] of [
      [6, "m-m", V],
      [7, "m-v", "MATE"],
      [8, "m-m", V],
    ] as const) {
      expect(at("g-1", seq)).toEqual({
        type: "reaction.removed",
        data: {
          message_id: msg,
          conversation_id: "g-1",
          user_id: who,
          emoji: "",
          server_seq: seq,
          server_timestamp: 1,
        },
      });
    }
    // Another's reaction on another's message is untouched.
    expect(at("g-1", 11)).toMatchObject({ type: "reaction.added", data: { emoji: "KEEP" } });
    expect(JSON.stringify(pageFromZero("g-1"))).not.toContain("OWN-EMOJI");
  });

  it("serves every pin of its messages, and every pin it made, as an unpin", () => {
    vanish();
    // MUTATION: the pin rewrite dropped - a newcomer replays a mate's pin of its message.
    expect(at("g-1", 9)).toEqual({
      type: "message.unpinned",
      data: { conversation_id: "g-1", message_id: "m-v", server_seq: 9, server_timestamp: 1 },
    });
    expect(at("g-1", 10)).toEqual({
      type: "message.unpinned",
      data: { conversation_id: "g-1", message_id: "m-m", server_seq: 10, server_timestamp: 1 },
    });
    expect(at("g-1", 12)).toMatchObject({ type: "message.pinned", data: { pinned_by: "MATE" } });
    // member.purged still comes after all of it.
    expect(at("g-1", 13).type).toBe("member.purged");
  });

  it("tells no group it was only invited to, nor one it left before the log's reach", () => {
    member("g-3", "MATE");
    member("g-3", V);
    run(
      `UPDATE conversation_participants SET left_at = '2020-01-01T00:00:00.000Z'
         WHERE conversation_id = 'g-3' AND user_id = ?`,
      V,
    );
    member("g-4", "MATE");
    run(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at,
                                              invited_by, ever_member)
       VALUES ('g-4:v', 'g-4', ?, 'PENDING', 't', 'MATE', 0)`,
      V,
    );
    // A member who left recently is still in the log's reach.
    member("g-5", "MATE");
    member("g-5", V);
    run(
      `UPDATE conversation_participants SET left_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days')
         WHERE conversation_id = 'g-5' AND user_id = ?`,
      V,
    );
    vanish();
    const told = all(`SELECT topic FROM events WHERE type = 'member.purged' ORDER BY topic`).map(
      r => r.topic,
    );
    // MUTATION: the reach dropped - g-3 and g-4 learn that the account existed.
    expect(told).toEqual(["conversation/g-1", "conversation/g-5", "conversation/r-1"]);
  });
});
