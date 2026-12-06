/**
 * Where a confirm may go: where presence goes.
 * The local rule, executed against the local schema.
 */
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { presenceSharedWith } from "@/core/use-cases/session/sessionConfirm";

const T0 = "2026-10-21T10:00:00.000Z";
let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  for (const u of ["me", "bob"]) {
    db.raw
      .prepare(`INSERT INTO users (user_id, created_at, updated_at) VALUES (?, ?, ?)`)
      .run(u, T0, T0);
  }
});
afterEach(() => db.close());

function conversation(
  id: string,
  type: string,
  statuses: [string, string] = ["ACCEPTED", "ACCEPTED"],
) {
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, ?, 'me', ?, ?)`,
    )
    .run(id, type, T0, T0);
  (["me", "bob"] as const).forEach((u, i) =>
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, acceptance_status)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(`${id}:${u}`, id, u, T0, statuses[i]),
  );
}
const shared = () => presenceSharedWith(db, "me", "bob");

it("goes to an accepted, active DM", async () => {
  conversation("dm", "DIRECT");
  expect(await shared()).toBe(true);
});

it("goes to this account's own devices always", async () => {
  expect(await presenceSharedWith(db, "me", "me")).toBe(true);
});

it("does not go to a stranger whose request is pending", async () => {
  conversation("dm", "DIRECT", ["PENDING", "ACCEPTED"]);
  // MUTATION: no acceptance check — a stranger with a message request learns
  // when each of this account's devices runs.
  expect(await shared()).toBe(false);
});

it("does not go through a shared group", async () => {
  conversation("g", "GROUP");
  expect(await shared()).toBe(false);
});

it("does not go across a block, either way", async () => {
  conversation("dm", "DIRECT");
  db.raw
    .prepare(
      `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at) VALUES ('bob', 'me', ?)`,
    )
    .run(T0);
  expect(await shared()).toBe(false);
});

it("does not go while this account is incognito", async () => {
  conversation("dm", "DIRECT");
  db.raw.prepare(`UPDATE users SET ghost_trail_enabled = 1 WHERE user_id = 'me'`).run();
  // MUTATION: no incognito check.
  expect(await shared()).toBe(false);
});

it("does not go after either one left", async () => {
  conversation("dm", "DIRECT");
  db.raw.prepare(`UPDATE conversation_participants SET left_at = ? WHERE user_id = 'bob'`).run(T0);
  expect(await shared()).toBe(false);
});
