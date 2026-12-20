/**
 * attachment.upload-meta's commit, EXECUTED.
 *
 * serverless/attachment-upload-meta/function_test.go holds the commit's shape;
 * these run the exact statements it commits — written to
 * tests/vectors/attachment-upload-meta-ops.json by
 * serverless/attachment-upload-meta/vectors_test.go, which fails when the code
 * stops producing them — against a real SQLite with db/schema.server.sql, a
 * commit failing as the host fails it: whole, at the statement that failed.
 *
 * What it holds: the id's claim is the message's own (message-create's) or
 * taken here for a message older than the claims; an id another message holds —
 * by its claim or by its row — fails the commit at the change, nothing claimed,
 * stored or announced; the event is the row the commit stored.
 *
 * And the reservation (migration 0177): an attachment is stored
 * only under the caller's live reservation of its sealed size (the
 * padded object's, the only size the server is told), which the
 * commit consumes; without one, past it, or for another size, the commit is
 * refused by name and writes nothing but its record.
 *
 * And the member: only an accepted, current participant
 * registers a file, judged in the commit (a DM's file is `attachment.claim`'s;
 * no DM row, no person's block, is judged here). The file's name is neither stored nor announced,
 * whatever an older build sends.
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
      readFileSync(join(ROOT, "tests", "vectors", "attachment-upload-meta-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
/** The clock the vectors were made at (vectors_test.go `Host.ClockMs`). */
const NOW = 1792764000000;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c1', 'GROUP', 'A', 't', 't', 'ACTIVE');
           -- U and A are members of c1; R only asked to join it.
           INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by)
           VALUES ('c1:U', 'c1', 'U', 'MEMBER', 't', 'ACCEPTED', NULL),
                  ('c1:A', 'c1', 'A', 'OWNER', 't', 'ACCEPTED', NULL),
                  ('c1:R', 'c1', 'R', 'MEMBER', 't', 'PENDING', 'R');
           INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
           VALUES ('m1', 'c1', 'U', 'x', 't', 7), ('m-old', 'c1', 'U', 'x', 't', 3), ('m-alice', 'c1', 'A', 'x', 't', 5),
                  ('m-r', 'c1', 'R', 'x', 't', 8);
           -- message-create claimed m1's id, and Alice's message holds hers;
           -- m-old was stored before the claims existed.
           INSERT INTO attachment_claims (attachment_id, message_id, conversation_id)
           VALUES ('att-own', 'm1', 'c1'), ('att-alice', 'm-alice', 'c1');
           -- A row under an id no claim names, another message's.
           INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id)
           VALUES ('att-row', 'm-alice', 'IMAGE', 'QmAlice');
           -- The reservations attachment.reserve granted U: live at the
           -- vectors' clock (${NOW}), for the 1105 sealed bytes each request declares
           -- (a 10-byte file) — one past its expiry, one for another size;
           -- 'att-unreserved' has none.
           INSERT INTO attachment_reservations
             (attachment_id, user_id, sealed_bytes, expires_at, created_at)
           VALUES ('att-own', 'U', 1105, ${NOW + 1000}, ${NOW}),
                  ('att-legacy', 'U', 1105, ${NOW + 1000}, ${NOW}),
                  ('att-alice', 'U', 1105, ${NOW + 1000}, ${NOW}),
                  ('att-row', 'U', 1105, ${NOW + 1000}, ${NOW}),
                  ('att-expired', 'U', 1105, ${NOW}, ${NOW - 1000}),
                  ('att-resized', 'U', 102, ${NOW + 1000}, ${NOW}),
                  ('att-r', 'R', 1105, ${NOW + 1000}, ${NOW})`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
function run(
  ops: Op[],
): { reads: Rows[]; affected: number[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else affected.push(Number(st.run(...args).changes));
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads, affected };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const recordIndex = (ops: Op[]) =>
  ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
const at = (ops: Op[], fragment: string) => ops.findIndex(o => o.sql.includes(fragment));
const claims = () =>
  all(`SELECT attachment_id, message_id FROM attachment_claims ORDER BY attachment_id`);
const rows = () =>
  all(`SELECT attachment_id, message_id FROM message_attachments ORDER BY attachment_id`);
const reservations = () =>
  all(`SELECT attachment_id FROM attachment_reservations ORDER BY attachment_id`).map(
    r => r.attachment_id,
  );

describe("attachment.upload-meta", () => {
  test("an id its message claimed already: the row, its event from that row at its seq, the claim untouched", () => {
    const { reads } = committed(VECTORS["att-own for m1"]);

    expect(rows()).toContainEqual({ attachment_id: "att-own", message_id: "m1" });
    expect(claims()).toEqual([
      { attachment_id: "att-alice", message_id: "m-alice" },
      { attachment_id: "att-own", message_id: "m1" },
    ]);
    const ev = all(`SELECT topic, seq, type, data FROM events`);
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/c1", 1, "attachment.uploaded"],
    ]);
    expect(JSON.parse(String(ev[0].data))).toMatchObject({
      attachment_id: "att-own",
      message_id: "m1",
      conversation_id: "c1",
      file_id: "11112222333344445555666677778888",
      mime_type: "image/jpeg",
      // The stored object's size, padded: never the plaintext's.
      size_bytes: 1105,
      attachment_type: "IMAGE",
      created_seq: 7,
      server_seq: 1,
    });
    // MUTATION: the name an older build sent, stored or announced.
    expect(JSON.parse(String(ev[0].data))).not.toHaveProperty("original_name");
    expect(
      all(`SELECT file_name FROM message_attachments WHERE attachment_id = 'att-own'`)[0]
        ?.file_name,
    ).toBeNull();
    const rec = reads[reads.length - 1][0];
    expect(JSON.parse(String(rec?.answer))).toEqual({
      result: { attachment_id: "att-own", server_seq: 1 },
    });
    // MUTATION: the thumbnail's file not stored — it can never be counted in
    // use, and a recipient naming it releases it.
    expect(
      all(`SELECT thumbnail_file_id FROM message_attachments WHERE attachment_id = 'att-own'`)[0]
        ?.thumbnail_file_id,
    ).toBe("fedcba9876543210fedcba9876543210");
    // And its stored size as the host measured it (2048 in the vectors),
    // counted with the file in the sender's storage.
    expect(
      all(`SELECT thumbnail_size FROM message_attachments WHERE attachment_id = 'att-own'`)[0]
        ?.thumbnail_size,
    ).toBe(2048);
  });

  test("an id no message has claimed is claimed for this one, in the same commit", () => {
    committed(VECTORS["att-legacy for m-old"]);

    expect(claims()).toContainEqual({ attachment_id: "att-legacy", message_id: "m-old" });
    expect(rows()).toContainEqual({ attachment_id: "att-legacy", message_id: "m-old" });
  });

  test("an id another message's claim holds fails at the claim: nothing claimed, stored or announced", () => {
    const ops = VECTORS["att-alice for m1"];

    const r = run(ops);

    expect(r).toEqual({ failedAt: at(ops, "INSERT INTO attachment_claims"), constraint: true });
    expect(at(ops, "INSERT INTO attachment_claims")).toBeGreaterThan(recordIndex(ops));
    expect(claims()).toContainEqual({ attachment_id: "att-alice", message_id: "m-alice" });
    expect(rows().filter(x => x.attachment_id === "att-alice")).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
  });

  test("an id another message's row holds fails at the row — never skipped and announced", () => {
    const ops = VECTORS["att-row for m1"];

    const r = run(ops);

    expect(r).toEqual({ failedAt: at(ops, "INTO message_attachments"), constraint: true });
    expect(rows()).toContainEqual({ attachment_id: "att-row", message_id: "m-alice" });
    expect(claims().filter(x => x.attachment_id === "att-row")).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["att-own for m1"]);
    const ops = VECTORS["att-own for m1"];

    expect(run(ops)).toEqual({ failedAt: recordIndex(ops), constraint: true });
    expect(all(`SELECT * FROM events`)).toHaveLength(1);
  });

  test("the reservation is consumed by the commit that stores its file", () => {
    committed(VECTORS["att-own for m1"]);
    // MUTATION: the reservation kept — it would count against the quota beside
    // the row that now counts the same file, for days.
    expect(reservations()).not.toContain("att-own");
    expect(reservations()).toContain("att-legacy");
  });

  test.each([
    ["att-unreserved for m1", "att-unreserved", "CONFLICT", "reservation_missing"],
    ["att-expired for m1", "att-expired", "CONFLICT", "reservation_expired"],
    ["att-resized for m1", "att-resized", "VALIDATION_FAILED", "size_differs_from_reservation"],
  ])(
    "%s: refused by name, final, nothing stored, claimed or announced",
    (name, id, code, reason) => {
      const { reads } = committed(VECTORS[name]);

      // MUTATION: the guard dropped — the file is stored under no reservation.
      expect(rows().filter(r => r.attachment_id === id)).toEqual([]);
      expect(claims().filter(r => r.attachment_id === id)).toEqual([]);
      expect(all(`SELECT * FROM events`)).toEqual([]);
      const rec = reads[reads.length - 1][0];
      expect(rec?.applied).toBe(0);
      expect(JSON.parse(String(rec?.answer))).toEqual({
        result: null,
        error: { code, message: reason, retryable: false, details: { reason } },
      });
      // A refused registration consumes nothing.
      if (id !== "att-unreserved") expect(reservations()).toContain(id);
    },
  );

  test.each([
    ["the file", "11112222333344445555666677778888"],
    ["the thumbnail", "fedcba9876543210fedcba9876543210"],
  ])(
    "%s another upload's claim holds is refused file_claimed, nothing stored",
    (_what, cid) => {
      // Alice's file, claimed from a DM; a member who received it names it in
      // a public group's message.
      db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
               VALUES ('${cid}', 'alice', 'att-dm', 1105, 1, 9e9)`);
      const { reads } = committed(VECTORS["att-own for m1"]);
      // MUTATION: the claim not read in the guard — the row is stored, minted
      // fetch caps for the group, and unpinned by its sender's clearing.
      expect(rows().filter(r => r.attachment_id === "att-own")).toEqual([]);
      expect(all(`SELECT * FROM events`)).toEqual([]);
      expect(reservations()).toContain("att-own");
      const rec = reads[reads.length - 1][0];
      expect(rec?.applied).toBe(0);
      expect(JSON.parse(String(rec?.answer)).error).toEqual({
        code: "CONFLICT",
        message: "file_claimed",
        retryable: false,
        details: { reason: "file_claimed" },
      });
      // A claim released is being let go: still refused, or the file Alice
      // deleted for everyone stays fetchable in that group (the refusal's
      // record cleared, as a new request would bring its own).
      db.exec(`UPDATE file_claims SET released_min = 5; DELETE FROM idempotency_log`);
      committed(VECTORS["att-own for m1"]);
      // MUTATION: `released_min IS NULL` back in the guard.
      expect(rows().filter(r => r.attachment_id === "att-own")).toEqual([]);
      // Erased (the claim gone with its file): nothing holds it any more.
      db.exec(`DELETE FROM file_claims; DELETE FROM idempotency_log`);
      committed(VECTORS["att-own for m1"]);
      expect(rows()).toContainEqual({ attachment_id: "att-own", message_id: "m1" });
    },
  );

  test("a file queued for erasure is refused file_claimed until it is erased", () => {
    db.exec(`INSERT INTO file_erasures (file_id, privacy, queued_min) VALUES ('11112222333344445555666677778888', 1, 1)`);
    committed(VECTORS["att-own for m1"]);
    // MUTATION: the queue not read in the guard — a public group's released
    // file registered again and kept on the network.
    expect(rows().filter(r => r.attachment_id === "att-own")).toEqual([]);
    db.exec(`DELETE FROM file_erasures; DELETE FROM idempotency_log`);
    committed(VECTORS["att-own for m1"]);
    expect(rows()).toContainEqual({ attachment_id: "att-own", message_id: "m1" });
  });

  test("a deleted message registers no file: refused message_deleted", () => {
    db.exec(`UPDATE messages SET deleted_at = '2026-12-20T12:00:00.000Z' WHERE message_id = 'm1'`);
    const { reads } = committed(VECTORS["att-own for m1"]);
    // MUTATION: the parent not read in the guard — a deleted message's file pinned,
    // counted in the quota and never erased.
    expect(rows().filter(r => r.attachment_id === "att-own")).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    const rec = reads[reads.length - 1][0];
    expect(rec?.applied).toBe(0);
    expect(JSON.parse(String(rec?.answer)).error).toMatchObject({
      code: "CONFLICT",
      details: { reason: "message_deleted" },
    });
  });

  /** A commit refused by its guard: nothing stored, its refusal named. */
  function refusedAs(name: string, id: string, reason: string) {
    const { reads } = committed(VECTORS[name]);
    expect(rows().filter(r => r.attachment_id === id)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(reservations()).toContain(id);
    const rec = reads[reads.length - 1][0];
    expect(rec?.applied).toBe(0);
    expect(JSON.parse(String(rec?.answer)).error).toMatchObject({
      code: "AUTH_FORBIDDEN",
      details: { reason },
    });
  }

  test("a join requester registers no file: it is no member", () => {
    // MUTATION: the guard without the accepted-member term.
    refusedAs("att-r for m-r by R", "att-r", "not_a_participant");
  });

  test("a member removed before the commit registers nothing", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'U' AND conversation_id = 'c1'`,
    );
    refusedAs("att-own for m1", "att-own", "not_a_participant");
  });

  test("no statement of the commit names a DM or a person's block", () => {
    // MUTATION: a block term brought back into the guard — a table the server
    // no longer has, for a conversation kind it no longer holds.
    for (const op of VECTORS["att-own for m1"]) {
      expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
        sql: op.sql,
        dm: false,
      });
    }
  });
});
