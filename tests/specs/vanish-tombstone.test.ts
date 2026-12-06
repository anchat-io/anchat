/**
 * Vanish tombstone across EVERY repository that carries it (Tier 3).
 *
 * When a user vanishes, `purged_users` records a tombstone and their rows are
 * deleted locally. But the events that mention them are still in the server's
 * log, and a device that was BACKGROUND during the purge receives them on
 * catch-up — AFTER the deletion. Every `*FromSync` write path therefore has to
 * refuse them, or the vanished user is re-materialised: back in the member
 * list, back on a message, back on a reaction.
 *
 * The guard is duplicated in NINE repositories — there is no shared enforcement
 * point. One that forgets it is a silent leak, and the only thing that would
 * catch it is a test that checks all of them the same way. That is this file.
 *
 * MessageRepository and ConversationParticipantRepository are covered in
 * message-repository.test.ts, where they sit alongside their LWW cases.
 *
 * A repository with TWO user columns (blocker/blocked, from/to) is checked once
 * per column: a guard that only tests the first is exactly the kind of
 * half-applied fix this file exists to catch.
 */
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { applyPeerProfile } from "@/infrastructure/profile/profileRows";
import { makeTestDb, count, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const purge = (userId: string) =>
  db.raw
    .prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, ?)`)
    .run(userId, "2026-01-01T00:00:00.000Z");

const NOW = "2026-01-01T00:00:00.000Z";

/**
 * One case per (repository, user column). `write` performs the sync write with
 * the given ids; `table` is read directly, never through the code under test.
 */
const CASES: {
  name: string;
  table: string;
  /** Which user column this case purges. */
  column: string;
  write: (self: string, peer: string) => Promise<void>;
  /** The id passed in the purged column, given (self, peer). */
  purged: (self: string, peer: string) => string;
}[] = [
  // A person's calls blocked is the account's own record: no server event
  // writes `call_blocks` any more, so there is no applier here to hold to the purge.
  {
    name: "MessagePinRepository.upsertFromSync",
    table: "message_pins",
    column: "pinned_by",
    purged: (_self, peer) => peer,
    write: (_self, peer) =>
      new MessagePinRepository(db).upsertFromSync(
        {
          pin_id: "pin-1",
          conversation_id: "c1",
          message_id: "m1",
          pinned_by: peer,
          pinned_at: NOW,
          server_seq: 1,
        } as never,
        db.tx() as never,
      ),
  },
  {
    name: "MessageReactionRepository.upsertFromSync",
    table: "message_reactions",
    column: "user_id",
    purged: (_self, peer) => peer,
    write: (_self, peer) =>
      new MessageReactionRepository(db).upsertFromSync(
        {
          reaction_id: "00000000-0000-4000-8000-000000000001",
          message_id: "m1",
          user_id: peer,
          emoji: "👍",
          created_at: NOW,
          server_seq: 1,
        } as never,
        "c1",
        db.tx() as never,
      ),
  },
  {
    name: "MessageReceiptRepository.upsertFromSync",
    table: "message_receipts",
    column: "user_id",
    purged: (_self, peer) => peer,
    write: (_self, peer) =>
      new MessageReceiptRepository(db).upsertFromSync(
        {
          receipt_id: "rc-1",
          message_id: "m1",
          conversation_id: "c1",
          user_id: peer,
          status: "READ",
          timestamp: NOW,
          server_seq: 1,
        } as never,
        db.tx() as never,
      ),
  },
  // A person's block (`user_blocks`) is no server word: it is the
  // account's own `block` record, projected by the records, and the
  // server's applyActive refuses the kind.
  {
    // The ONE writer of a peer's profile columns.
    name: "applyPeerProfile (ProfileSync)",
    table: "users",
    column: "user_id",
    purged: (_self, peer) => peer,
    write: (_self, peer) =>
      applyPeerProfile(db.tx() as never, peer, {
        tier: 1,
        digestHex: "d1",
        pairDigestHex: "pair",
        plaintext: {
          suite: 1,
          userId: peer,
          epoch: 1,
          version: 1,
          username: "ghost",
          displayName: "",
          bio: "",
          avatar: { kind: 0 },
          ghostTrail: false,
          screenshotBlock: false,
        },
      }).then(() => undefined),
  },
];

describe.each(CASES)("$name [$column]", ({ table, purged, write }) => {
  const SELF = "self-1";
  const PEER = "peer-1";

  it("writes the row when nobody is purged", async () => {
    const before = count(db, table);

    await write(SELF, PEER);

    // The control. Without it, the guard test below passes for a repository
    // whose write is broken for everyone — which proves nothing about the
    // tombstone.
    expect(count(db, table)).toBe(before + 1);
  });

  it("refuses the row when that user is purged", async () => {
    purge(purged(SELF, PEER));
    const before = count(db, table);

    await write(SELF, PEER);

    // A replayed event must not resurrect a vanished user. There is no repair
    // path once it lands: the row looks legitimate and nothing later removes it.
    expect(count(db, table)).toBe(before);
  });
});
