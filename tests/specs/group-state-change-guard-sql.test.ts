/**
 * Who may change a public group's membership on its chain, EXECUTED.
 *
 * The condition group-state.publish holds a link's membership change to in its
 * commit — written to tests/vectors/group-state-change-guard.json by
 * serverless/oramahost/groupstatechange_test.go, which fails when the code
 * stops producing it — run against a real SQLite with db/schema.server.sql.
 *
 * A link may drop only someone who is not present, and only an accepted,
 * current owner or admin may add, and only someone present. Present: a current
 * accepted participant, or one an admin invited who has not answered — never a
 * join request.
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
      readFileSync(join(ROOT, "tests", "vectors", "group-state-change-guard.json"), "utf8"),
    ) as Vector[]
  ).map(v => [v.name, v]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public)
           VALUES ('g1', 'GROUP', 'owner', 't', 't', 1);
           INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, requested_by, left_at)
           VALUES ('g1:owner', 'g1', 'owner', 'OWNER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:admin', 'g1', 'admin', 'ADMIN', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:m1', 'g1', 'm1', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL),
                  ('g1:m2', 'g1', 'm2', 'MEMBER', 't', NULL, NULL, NULL, NULL),
                  ('g1:gone', 'g1', 'gone', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, 'left'),
                  ('g1:asker', 'g1', 'asker', 'MEMBER', 't', 'PENDING', NULL, 'asker', NULL),
                  ('g1:invitee', 'g1', 'invitee', 'MEMBER', 't', 'PENDING', 'admin', NULL, NULL);`);
});
afterEach(() => db.close());

const holds = (name: string) => {
  const v = VECTORS[name];
  if (!v) throw new Error(`no vector ${name}`);
  return (db.prepare(v.sql).get(...(v.args as never[])) as { ok: number }).ok === 1;
};

describe("a link's membership change is the group's", () => {
  test("a plain member drops nobody present — a member, a NULL-status member, an invitee", () => {
    // MUTATION: the dropped term removed — any member signs the others out.
    expect(holds("m1 drops m2")).toBe(false);
    expect(holds("m1 drops invitee")).toBe(false);
  });

  test("a plain member closes a departure: someone gone, or only asking, is dropped", () => {
    expect(holds("m1 drops gone")).toBe(true);
    // A leaver's own join request must not keep it in the chain.
    expect(holds("m1 drops asker")).toBe(true);
  });

  test("a plain member adds nobody, even someone invited", () => {
    // MUTATION: AdminStands removed from the add term.
    expect(holds("m1 adds invitee")).toBe(false);
  });

  test("an admin adds someone present, never a stranger", () => {
    expect(holds("admin adds invitee")).toBe(true);
    // MUTATION: the presence count dropped from the add term.
    expect(holds("admin adds stranger")).toBe(false);
    expect(holds("admin adds invitee, drops gone")).toBe(true);
  });

  test("an admin drops nobody present either: a removal's link follows the removal", () => {
    expect(holds("admin drops m2")).toBe(false);
  });

  test("a rekey — no change — is any member's", () => {
    expect(holds("m1 rekeys")).toBe(true);
  });

  test("an admin who left adds nobody", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 'x' WHERE user_id = 'admin'`);
    expect(holds("admin adds invitee")).toBe(false);
  });

  test("a publish moves no role the rows have not moved", () => {
    // MUTATION: the roles term removed — a promotion published on its own lands
    // in the chain with the row still MEMBER, and every member then refuses that
    // admin's acts while the server allows them.
    expect(holds("owner promotes m1 by a publish")).toBe(false);
    expect(holds("admin crowns itself by a publish")).toBe(false);
  });

  test("a succession follows the rows the vanish already handed over", () => {
    // The fixture's owner stands in for the admin the vanish crowned: its row is
    // OWNER already, and the old owner it drops is gone.
    expect(holds("successor the rows crowned drops the gone owner")).toBe(true);
    // MUTATION: the role compared on a row that left — a successor who left since keeps the claim.
    db.exec(`UPDATE conversation_participants SET left_at = 'x' WHERE user_id = 'owner'`);
    expect(holds("successor the rows crowned drops the gone owner")).toBe(false);
  });
});
