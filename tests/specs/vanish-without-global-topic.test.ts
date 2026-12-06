/**
 * A vanish reaches a
 * peer WITHOUT `users/global`.
 *
 * The live `user.updated` with `vanished_at` on `users/global` was the "reliable
 * live channel" (settingsBackground.ts called `account.purged` best-effort). The
 * topic is closed, so the vanish must be proved on the two channels that remain
 * before the branch may go:
 *
 *   1. `account.purged` on the peer's own feed applies LIVE: the profile row is
 *      erased, the tombstone written, the DM closed — in the apply transaction.
 *   2. `users.reconcile` at boot covers a group co-member that was offline past
 *      the 7-day log: it purges what the server says vanished, and an id the
 *      server left out (not related) is NOT concluded to be alive or dead — it
 *      is kept. It names ONLY accounts of the account plane (`relationOf`): a DM
 *      contact's vanish comes through its door, and an account with
 *      no relation is asked nothing — the call used to hand the server every
 *      contact and every looked-up account at each boot.
 *
 * Real local SQLite; the server's answer is scripted.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockInvoke = jest.fn();
jest.mock("@/auth/authRpc", () => ({ authRpcInvoke: (...a: unknown[]) => mockInvoke(...a) }));

import nacl from "tweetnacl";

import { applyAccountPurged } from "@/infrastructure/sync/applyHandlers/account";
import { bindPlaneOf } from "@/infrastructure/delivery/planeOf";
import { vanishAccount } from "@/core/use-cases/settings";
import { reconcilePurgedUsers } from "@/infrastructure/sync/reconcilePurgedUsers";
import { count, makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let unbind: () => void;
beforeEach(() => {
  db = makeTestDb();
  unbind = bindPlaneOf({ selfUserId: "me", db, closing: () => false });
  mockInvoke.mockReset();
  const user = db.raw.prepare(
    `INSERT INTO users (user_id, username, display_name, bio, is_active, status, created_at, updated_at, profile_version)
     VALUES (?, ?, ?, 'a bio', 1, 'OFFLINE', 't', 't', 3)`,
  );
  user.run("me", "me", "Me");
  user.run("peer", "peer", "Peer");
  user.run("stranger", "stranger", "Stranger");
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES ('dm1', 'DIRECT', 'ACTIVE', 'me', 't', 't')`,
    )
    .run();
  const part = db.raw.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
     VALUES (?, 'dm1', ?, 'MEMBER', 'ACCEPTED', 't')`,
  );
  part.run("dm1:me", "me");
  part.run("dm1:peer", "peer");
  // peer is a contact (its DM is this device's own projection); gus shares a
  // group the server hosts; stranger is a stub a private lookup left.
  db.raw
    .prepare(
      `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
       VALUES ('peer', 'dm1', 1, 'active', 0)`,
    )
    .run();
  user.run("gus", "gus", "Gus");
  // g1 is a PUBLIC group (archive): the server hosts it, so gus is an account-plane
  // relation. A PRIVATE group's rows relate nothing on this plane.
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES ('g1', 'GROUP', 'ACTIVE', 'me', 't', 't', 'archive')`,
    )
    .run();
  const member = db.raw.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
     VALUES (?, 'g1', ?, 'MEMBER', 'ACCEPTED', 't')`,
  );
  member.run("g1:me", "me");
  member.run("g1:gus", "gus");
});
afterEach(() => {
  unbind();
  db.close();
});

const deps = { selfUserId: () => "me" } as never;
const profileOf = (id: string) =>
  db.raw.prepare(`SELECT user_id, display_name, bio FROM users WHERE user_id = ?`).get(id) ?? null;
const tombstoned = (id: string) => count(db, "purged_users", "user_id = ?", [id]) === 1;

// The other half of what 2. names: a PRIVATE group's co-member is no
// account-plane relation (the server never saw the group), so `users.reconcile` is not
// how its vanish is learned. The vanishing device tells it as it tells a contact (a
// `co_member` record is a relation through pair doors), and a door answers
// `ACCOUNT_VANISHED` for one that missed it.
describe("2b. a private group's co-member is learned through its door, not by users.reconcile", () => {
  const infra = () => ({ db, emitter: { emit: () => undefined } }) as never;

  beforeEach(() => {
    const user = db.raw.prepare(
      `INSERT INTO users (user_id, username, display_name, bio, is_active, status, created_at, updated_at, profile_version)
       VALUES ('pat', 'pat', 'Pat', 'a bio', 1, 'OFFLINE', 't', 't', 3)`,
    );
    user.run();
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('pg', 'GROUP', 'ACTIVE', 'me', 't', 't', 'sender-keys')`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
         VALUES ('pg:pat', 'pg', 'pat', 'MEMBER', 'ACCEPTED', 't')`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('pat', 'co-member:pat', 1, 'co_member', 0)`,
      )
      .run();
  });

  it("users.reconcile names the public co-member and never the private one", async () => {
    mockInvoke.mockResolvedValueOnce({ purged: [], dropped: 0 });
    await reconcilePurgedUsers(infra(), "me");
    // MUTATION: the private group's rows read as an account-plane relation (planeOf).
    expect((mockInvoke.mock.calls[0][1] as { user_ids: string[] }).user_ids).toEqual(["gus"]);
  });

  it("the vanishing device tells active contacts and private co-members alike", async () => {
    const asked: unknown[] = [];
    await vanishAccount(
      {
        userId: "me",
        suite: 1,
        deviceId: "d1",
        deviceSecretKey: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7)).secretKey,
        rosterVersion: 1,
        credential: { ed25519_pub: "", x25519_pub: "", mlkem_pub: "" },
      },
      {
        db: db as never,
        outbox: { enqueue: async () => ({ outbox_id: "o" }) } as never,
        contacts: {
          listContacts: async (states: unknown) => {
            asked.push(states);
            return [];
          },
        } as never,
        groups: { handOverOwned: async () => [] },
      },
    );
    // MUTATION: `"co_member"` dropped from the states the vanish tells.
    expect(asked).toEqual([["active", "co_member"]]);
  });
});

describe("1. account.purged applies live, in the apply transaction", () => {
  it("erases the peer's profile row and tombstones them, leaving the DM to its own erase", async () => {
    await db.runInTransaction(tx =>
      applyAccountPurged(deps)(
        { user_id: "peer", purged_at: "2026-11-02T10:00:00.000Z" },
        tx as never,
        {} as never,
      ),
    );
    // MUTATION: an apply handler that only emits leaves the vanished peer's name and bio on the device.
    expect(profileOf("peer")).toBeNull();
    expect(tombstoned("peer")).toBe(true);
    // The server names no DM, so the purge does not end one: a
    // vanished contact's DM is erased by its owner (`erasePeerVanished`, from
    // its `account.vanishing` deposit or its door's ACCOUNT_VANISHED).
    expect(
      db.raw.prepare(`SELECT status FROM conversations WHERE conversation_id = 'dm1'`).get(),
    ).toEqual({
      status: "ACTIVE",
    });
    // Nobody else is touched.
    expect(profileOf("stranger")).not.toBeNull();
  });

  it("is idempotent: the same event delivered twice changes nothing more", async () => {
    const apply = () =>
      db.runInTransaction(tx =>
        applyAccountPurged(deps)(
          { user_id: "peer", purged_at: "2026-11-02T10:00:00.000Z" },
          tx as never,
          {} as never,
        ),
      );
    await apply();
    await apply();
    expect(count(db, "purged_users")).toBe(1);
  });
});

describe("2. users.reconcile covers a group co-member that was offline past the log", () => {
  const infra = () => ({ db, emitter: { emit: () => undefined } }) as never;
  const asked = () => (mockInvoke.mock.calls[0][1] as { user_ids: string[] }).user_ids;

  it("purges what the server says vanished", async () => {
    mockInvoke.mockResolvedValueOnce({ purged: ["gus"], dropped: 0 });
    const purged = await reconcilePurgedUsers(infra(), "me");
    expect(purged).toBe(1);
    expect(profileOf("gus")).toBeNull();
    expect(tombstoned("gus")).toBe(true);
  });

  it("names the group co-member alone: never a contact, never an account with no relation, never itself", async () => {
    mockInvoke.mockResolvedValueOnce({ purged: [], dropped: 0 });
    await reconcilePurgedUsers(infra(), "me");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0][0]).toBe("users.reconcile");
    // MUTATION: every `users` row named — the server is handed this account's
    // DM contacts and everyone it looked up, at every boot.
    expect(asked()).toEqual(["gus"]);
  });

  it("asks the server nothing when no row is of the account plane", async () => {
    db.raw.prepare(`DELETE FROM conversation_participants WHERE conversation_id = 'g1'`).run();
    expect(await reconcilePurgedUsers(infra(), "me")).toBe(0);
    // MUTATION: an empty call still made — a boot with only contacts tells the
    // server nothing new, but a call per boot is a call nobody needs.
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("an id the server leaves out (not related) is neither purged nor marked alive: its row stays", async () => {
    // `users.reconcile` is gated: "dropped" is NOT "not vanished", and not vanished either.
    mockInvoke.mockResolvedValueOnce({ purged: [], dropped: 1 });
    expect(await reconcilePurgedUsers(infra(), "me")).toBe(0);
    expect(profileOf("gus")).not.toBeNull();
    expect(profileOf("stranger")).not.toBeNull();
    expect(profileOf("peer")).not.toBeNull();
    expect(count(db, "purged_users")).toBe(0);
  });
});
