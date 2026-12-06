/**
 * Accepting a group invitation the server refused because the group is full
 * (TIER_GATE): the accept's own local write is undone — the
 * invitation is an invitation again, which is what the server holds. A DM's
 * accept never reaches the server, so nothing of a DM is
 * this compensation's.
 */
import { rollbackRefusedGroupAccept } from "@/core/use-cases/conversations/rollbackRefusedGroupAccept";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
const local = () =>
  ({ runInTransaction: (fn: (tx: unknown) => Promise<unknown>) => fn(db.tx()) }) as never;
const member = (conv: string, user = "me") =>
  db.raw
    .prepare(
      `SELECT acceptance_status AS s, accepted_seq AS seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(conv, user) as { s: string; seq: number | null };

beforeEach(() => {
  db = makeTestDb();
  db.raw
    .exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
                 VALUES ('g-1', 'GROUP', 'X', 't', 't', 'ACTIVE');
               INSERT INTO conversation_participants (conversation_id, user_id, role, joined_at, acceptance_status, accepted_seq)
                 VALUES ('g-1', 'me', 'MEMBER', 't', 'ACCEPTED', 7), ('g-1', 'X', 'OWNER', 't', 'ACCEPTED', 1);`);
});
afterEach(() => db.close());

it("the member's accept is undone, unconfirmed again; the group and the others are not touched", async () => {
  await rollbackRefusedGroupAccept("g-1", "me", { db: local() });
  // MUTATION: accepted_seq kept → the device holds an acceptance the server never confirmed (0171).
  expect(member("g-1")).toEqual({ s: "PENDING", seq: null });
  expect(member("g-1", "X")).toEqual({ s: "ACCEPTED", seq: 1 });
  expect(
    db.raw.prepare(`SELECT status AS s FROM conversations WHERE conversation_id = 'g-1'`).get(),
  ).toEqual({ s: "ACTIVE" });
  expect(db.emitted.map(e => e.topic)).toEqual([
    "participants_changed:g-1",
    "conversations_changed",
  ]);
});
