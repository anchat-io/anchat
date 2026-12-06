/**
 * attachment.fetch-caps's read, EXECUTED.
 *
 * serverless/attachment-fetch-caps/function_test.go holds what the function
 * does with the answer (mint two caps per object, refuse by name); this runs
 * the exact statement it sends — written to
 * tests/vectors/attachment-fetch-caps-ops.json by that test, which fails when
 * the code stops producing it — against a real SQLite with db/schema.server.sql.
 *
 * What it holds: only a current, accepted member is a member; the file is the
 * one the group's message stored and still pins (a deleted message, an
 * unpinned file, an attachment of another group answer none); the thumbnail is
 * the one its message claimed.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [{ sql: FILE_OF }] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "attachment-fetch-caps-ops.json"), "utf8"),
) as { name: string; kind: string; sql: string }[];

const FILE = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ";
const THUMB = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, left_at)
           VALUES ('g1:M', 'g1', 'M', 'MEMBER', 't', 'ACCEPTED', NULL),
                  ('g1:L', 'g1', 'L', 'MEMBER', 't', 'ACCEPTED', 't2'),
                  ('g1:P', 'g1', 'P', 'MEMBER', 't', 'PENDING', NULL),
                  ('g2:M', 'g2', 'M', 'MEMBER', 't', 'ACCEPTED', NULL);
           INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
           VALUES ('m1', 'g1', 'A', 'x', 't', 1), ('m2', 'g2', 'A', 'x', 't', 1);
           INSERT INTO attachment_files (file_id, attachment_id, message_id, role)
           VALUES ('${FILE}', 'att-1', 'm1', 'file'), ('${THUMB}', 'att-1', 'm1', 'thumbnail');
           INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, file_size, thumbnail_file_id)
           VALUES ('att-1', 'm1', 'VIDEO', '${FILE}', 99, '${THUMB}')`);
});
afterEach(() => db.close());

type Row = { member: number; file_id: string; thumb_file_id: string; claimed: number };
const ask = (conversation: string, caller: string, attachment: string) =>
  db
    .prepare(FILE_OF)
    .get(conversation, caller, attachment, conversation, attachment, conversation) as Row;

describe("attachment.fetch-caps's read", () => {
  test("a current member reads the stored file and its thumbnail", () => {
    expect(ask("g1", "M", "att-1")).toEqual({
      member: 1,
      file_id: FILE,
      thumb_file_id: THUMB,
      claimed: 0,
    });
  });

  test("a member who left, or one whose admission is pending, is no member", () => {
    // MUTATION: `left_at IS NULL` or the acceptance dropped from the guard.
    expect(ask("g1", "L", "att-1").member).toBe(0);
    expect(ask("g1", "P", "att-1").member).toBe(0);
    expect(ask("g1", "X", "att-1").member).toBe(0);
  });

  test("an attachment of another group is not found in this one", () => {
    // MUTATION: the conversation unread — a member of g2 mints for g1's file.
    expect(ask("g2", "M", "att-1")).toEqual({
      member: 1,
      file_id: "",
      thumb_file_id: "",
      claimed: 0,
    });
  });

  test("a deleted message's file, or an unpinned one, is not found", () => {
    db.exec(`UPDATE message_attachments SET unpinned_at = 1 WHERE attachment_id = 'att-1'`);
    expect(ask("g1", "M", "att-1").file_id).toBe("");
    db.exec(`UPDATE message_attachments SET unpinned_at = NULL WHERE attachment_id = 'att-1';
             UPDATE messages SET deleted_at = 't3' WHERE message_id = 'm1'`);
    expect(ask("g1", "M", "att-1")).toEqual({
      member: 1,
      file_id: "",
      thumb_file_id: "",
      claimed: 0,
    });
  });

  test.each([
    ["the file", FILE],
    ["its thumbnail", THUMB],
  ])("%s held by another upload's claim is read as claimed", (_what, cid) => {
    // Alice's DM file, named in a public group's message by one who received it.
    db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
             VALUES ('${cid}', 'alice', 'att-dm', 99, 1, 9e9)`);
    // MUTATION: the claims unread — caps minted for Alice's file to every member.
    expect(ask("g1", "M", "att-1").claimed).toBe(1);
    // A claim released is being let go, and holds nothing.
    db.exec(`UPDATE file_claims SET released_min = 5`);
    expect(ask("g1", "M", "att-1").claimed).toBe(0);
  });

  test("a file not yet registered (claimed by its message, no row) is not found", () => {
    db.exec(`DELETE FROM message_attachments`);
    expect(ask("g1", "M", "att-1").file_id).toBe("");
  });
});
