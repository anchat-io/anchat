/**
 * A member who joins a public group after one of its members vanished holds
 * nothing of the vanished account after replaying the group's topic from 0 — on real SQLite, through the real apply handlers.
 *
 * The device never received `account.purged` (it was not a member then), so it
 * holds no tombstone of the account when its replay begins. What the server now
 * serves it (account-vanish's commit, tests/specs/account-vanish-replay-sql):
 * the account's `message.new` / `message.edited` erased to tombstones, its
 * reactions and pins as they were, and one `member.purged` after them.
 *   - an erased `message.new` lays in the tombstone row a delete leaves (no
 *     body, no attachment, nothing opened); an erased edit writes nothing;
 *   - the account's reactions, and every reaction on its messages, arrive as
 *     removals; every pin of its messages, or made by it, as an unpin;
 *   - `member.purged` purges the account as `account.purged` does: its
 *     reactions and the pins it made go, the tombstone is written, so nothing
 *     later brings them back;
 *   - this device's own account is never purged from a conversation topic.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  applyMessageEdited,
  applyMessageNew,
  applyMessagePinned,
  applyMessageUnpinned,
  applyReactionAdded,
  applyReactionRemoved,
  isErasedMessageEvent,
} from "@/infrastructure/sync/applyHandlers/messages";
import {
  applyMemberPurged,
  registerAccountApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/account";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import type { Tx } from "@/infrastructure/db";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const GONE = "gone";
const MATE = "mate";
const CONV = "g-1";
const VANISH_AT = "2026-09-16T10:00:00.000Z";

let fixture: LocalDbFixture;
beforeEach(async () => {
  fixture = await makeLocalDb();
  fixture.raw.exec(`
    INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
    VALUES ('${CONV}', 'GROUP', '${MATE}', 't', 't');
    INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
    VALUES ('${CONV}:${ME}', '${CONV}', '${ME}', 't'), ('${CONV}:${MATE}', '${CONV}', '${MATE}', 't'),
           ('${CONV}:${GONE}', '${CONV}', '${GONE}', 't');
    INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, created_seq)
    VALUES ('m-mate', '${CONV}', '${MATE}', 'anc3:x', 't', 5, 5);
  `);
});
afterEach(async () => {
  await fixture.close();
});

const event = (seq: number) => ({ server_timestamp: 1, seq }) as never;
const run = (fn: (tx: Tx) => Promise<void>) => fixture.db.runInTransaction(fn);
const n = (sql: string, ...args: unknown[]) =>
  (fixture.raw.prepare(sql).get(...(args as never[])) as { n: number }).n;

/** The tombstone the server rewrote an erased event to (oramahost/messageeventerase.go). */
const erased = (id: string, seq: number) => ({
  message_id: id,
  conversation_id: CONV,
  sender_id: GONE,
  created_seq: 3,
  sent_at: "2026-09-15T10:00:00.000Z",
  content_type: "TEXT",
  encryption_version: 4,
  server_seq: seq,
  server_timestamp: 1,
  encrypted_content: "",
  metadata: null,
  deleted_at: VANISH_AT,
});

/** Deps an erased event must never reach: any use throws. */
const untouchable = new Proxy(
  {},
  {
    get: (_t, key) => {
      throw new Error(`an erased event reached deps.${String(key)}`);
    },
  },
) as never;

describe("replaying a public group's topic from 0 after a vanish", () => {
  it("an erased message.new lands as a tombstone row, opening nothing; an erased edit writes nothing", async () => {
    expect(isErasedMessageEvent(erased("m-gone", 3))).toBe(true);
    const deps = { messageRepo: new MessageRepository(fixture.db as never) } as never;
    await run(tx => applyMessageNew(deps)(erased("m-gone", 3), tx, event(3)));
    // MUTATION: the guard dropped - the handler opens an empty body (deps used).
    await run(tx => applyMessageEdited(untouchable)(erased("m-gone", 4), tx, event(4)));
    expect(
      fixture.raw
        .prepare(
          `SELECT sender_id, encrypted_content, metadata, deleted_at, created_seq FROM messages WHERE message_id = 'm-gone'`,
        )
        .get(),
    ).toEqual({
      sender_id: GONE,
      encrypted_content: "",
      metadata: null,
      deleted_at: VANISH_AT,
      created_seq: 3,
    });
    expect(n(`SELECT COUNT(*) AS n FROM message_attachments`)).toBe(0);
  });

  it("the stream a vanish leaves served ends with nothing of the account, nor anything on its messages", async () => {
    const deps = {
      messageRepo: new MessageRepository(fixture.db as never),
      reactionRepo: new MessageReactionRepository(fixture.db as never),
      messagePinRepo: new MessagePinRepository(fixture.db as never),
    } as never;
    const removal = (message_id: string, user_id: string, seq: number) => ({
      conversation_id: CONV,
      message_id,
      user_id,
      emoji: "",
      server_seq: seq,
    });
    await run(tx => applyMessageNew(deps)(erased("m-gone", 3), tx, event(3)));
    await run(tx => applyReactionRemoved(deps)(removal("m-mate", GONE, 6), tx, event(6)));
    await run(tx => applyReactionRemoved(deps)(removal("m-gone", MATE, 7), tx, event(7)));
    await run(tx =>
      applyMessageUnpinned(deps)(
        { conversation_id: CONV, message_id: "m-gone", server_seq: 9 },
        tx,
        event(9),
      ),
    );
    await run(tx =>
      applyMemberPurged({ selfUserId: () => ME } as never)(
        { user_id: GONE, conversation_id: CONV, purged_at: VANISH_AT, server_seq: 13 },
        tx,
        event(13),
      ),
    );
    // MUTATION: the purge not reaching the tombstone row - the mate's reaction
    // on the gone message stays as an orphan row.
    expect(n(`SELECT COUNT(*) AS n FROM messages WHERE sender_id = ?`, GONE)).toBe(0);
    expect(
      n(
        `SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = 'm-gone' OR user_id = ?`,
        GONE,
      ),
    ).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM message_pins`)).toBe(0);
  });

  it("a live message event is not taken for an erased one", () => {
    expect(
      isErasedMessageEvent({ message_id: "m", deleted_at: null, encrypted_content: "x" }),
    ).toBe(false);
    expect(isErasedMessageEvent({ message_id: "m", encrypted_content: "x" })).toBe(false);
  });

  it("member.purged leaves no row, reaction, pin or membership of the account, and tombstones it", async () => {
    const deps = {
      reactionRepo: new MessageReactionRepository(fixture.db as never),
      messagePinRepo: new MessagePinRepository(fixture.db as never),
    } as never;
    // The replay: its reaction on a mate's message and its pin of it, as served.
    await run(tx =>
      applyReactionAdded(deps)(
        {
          conversation_id: CONV,
          reaction_id: "6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7",
          message_id: "m-mate",
          user_id: GONE,
          emoji: "x",
          created_at: "t",
          server_seq: 6,
        },
        tx,
        event(6),
      ),
    );
    await run(tx =>
      applyMessagePinned(deps)(
        {
          conversation_id: CONV,
          pin_id: "p-1",
          message_id: "m-mate",
          pinned_by: GONE,
          pinned_at: "t",
          server_seq: 7,
        },
        tx,
        event(7),
      ),
    );
    expect(n(`SELECT COUNT(*) AS n FROM message_reactions WHERE user_id = ?`, GONE)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM message_pins WHERE pinned_by = ?`, GONE)).toBe(1);

    await run(tx =>
      applyMemberPurged({ selfUserId: () => ME } as never)(
        { user_id: GONE, conversation_id: CONV, purged_at: VANISH_AT, server_seq: 8 },
        tx,
        event(8),
      ),
    );

    // MUTATION: the handler not registered / not purging - all of it stays.
    expect(n(`SELECT COUNT(*) AS n FROM message_reactions WHERE user_id = ?`, GONE)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM conversation_participants WHERE user_id = ?`, GONE)).toBe(
      0,
    );
    // MUTATION: the pins it made not deleted by the purge - a pin no other device holds.
    expect(n(`SELECT COUNT(*) AS n FROM message_pins WHERE pinned_by = ?`, GONE)).toBe(0);
    expect(await run2(tx => isUserPurged(tx, GONE))).toBe(true);
    // The mate's message and membership stand.
    expect(n(`SELECT COUNT(*) AS n FROM messages WHERE message_id = 'm-mate'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM conversation_participants WHERE user_id = ?`, MATE)).toBe(
      1,
    );
  });

  it("member.purged is a registered event type", () => {
    const types: string[] = [];
    registerAccountApplyHandlers(
      { registerHandler: (type: string) => types.push(type) } as never,
      { selfUserId: () => ME } as never,
    );
    // MUTATION: the registration dropped - a page carrying it is one this build cannot apply.
    expect(types).toContain("member.purged");
  });

  it("never purges this device's own account from a conversation topic", async () => {
    // MUTATION: the self guard dropped - the device erases its own membership.
    await run(tx =>
      applyMemberPurged({ selfUserId: () => ME } as never)(
        { user_id: ME, conversation_id: CONV, purged_at: VANISH_AT },
        tx,
        event(9),
      ),
    );
    expect(n(`SELECT COUNT(*) AS n FROM conversation_participants WHERE user_id = ?`, ME)).toBe(1);
    expect(await run2(tx => isUserPurged(tx, ME))).toBe(false);
  });
});

function run2<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return fixture.db.runInTransaction(fn);
}
