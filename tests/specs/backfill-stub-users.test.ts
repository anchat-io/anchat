/**
 * A backfill page names the accounts of a
 * conversation and carries NO profile. Each account it names gets a STUB local
 * `users` row (the id and the named state `profile-grant-missing`), so the joins
 * that read `users` keep working and the UI draws the placeholder, until
 * `ProfileSync` pulls the profile. This is how a profile reaches a related
 * account that has no `users` row: the row exists first, as a stub, and the
 * pull fills it.
 *
 * The page's old `users` array is NOT read — a server that still sent one would
 * otherwise write plaintext profiles back into the render source — and a vanished
 * account gets no stub. Real local SQLite.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { applyBackfillPage, newHeldRows } from "@/infrastructure/sync/backfillSnapshot";
import { count, makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const T = "2026-11-02T10:00:00.000Z";

function infra() {
  const anything = (): unknown =>
    new Proxy(
      {},
      {
        get: (_t, key) =>
          key === "then" ? undefined : async () => (String(key).startsWith("list") ? [] : null),
      },
    );
  return new Proxy(
    {
      db: { runInTransaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(db.tx()) },
      participantRepo: new ConversationParticipantRepository(db as never),
      emitter: { emit: () => undefined, emitImmediate: () => undefined },
    } as Record<string, unknown>,
    { get: (t, key: string) => (key in t ? t[key] : anything()) },
  );
}

const member = (user: string) => ({
  participant_id: `g1:${user}`,
  conversation_id: "g1",
  user_id: user,
  role: "MEMBER",
  acceptance_status: "ACCEPTED",
  joined_at: T,
  left_at: null,
  ghost_trail_exempt: 0,
  server_seq: 1,
});

const page = (extra: Record<string, unknown> = {}) =>
  ({
    cursor: 1,
    conversations: [{ conversation_id: "g1", conversation_type: "GROUP", server_seq: 1 }],
    participants: [member("alice"), member("bob")],
    ...extra,
  }) as never;

const run = (p: never) =>
  applyBackfillPage(p, infra() as never, "alice", new Date().toISOString(), newHeldRows());
const users = () =>
  db.raw
    .prepare(
      `SELECT user_id, username, display_name, profile_state, profile_version FROM users ORDER BY user_id`,
    )
    .all();

it("every account the page names gets a stub: the id, no name, the named state", async () => {
  await run(page());
  expect(users()).toEqual([
    {
      user_id: "alice",
      username: null,
      display_name: null,
      profile_state: "profile-grant-missing",
      profile_version: null,
    },
    {
      user_id: "bob",
      username: null,
      display_name: null,
      profile_state: "profile-grant-missing",
      profile_version: null,
    },
  ]);
});

it("a profile the page still carries in `users` is not written (MUTATION: reading page.users brings plaintext back)", async () => {
  await run(
    page({ users: [{ user_id: "bob", username: "leaked", display_name: "Leaked", bio: "x" }] }),
  );
  expect(
    db.raw.prepare(`SELECT username, display_name, bio FROM users WHERE user_id = 'bob'`).get(),
  ).toEqual({
    username: null,
    display_name: null,
    bio: null,
  });
});

it("a profile this device already holds is left alone", async () => {
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at, profile_version, profile_state)
       VALUES ('bob', 'bob', 'Bob', 1, 'OFFLINE', 't', 't', 5, NULL)`,
    )
    .run();
  await run(page());
  expect(
    db.raw
      .prepare(
        `SELECT display_name, profile_version, profile_state FROM users WHERE user_id = 'bob'`,
      )
      .get(),
  ).toEqual({
    display_name: "Bob",
    profile_version: 5,
    profile_state: null,
  });
});

it("a vanished account gets no stub: a backfill page must not resurrect it", async () => {
  db.raw.prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES ('bob', 't')`).run();
  await run(page());
  expect(count(db, "users", "user_id = 'bob'")).toBe(0);
});
