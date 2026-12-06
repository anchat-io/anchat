/**
 * The backfill snapshot and a group's ban list (decision
 * The list is secret at the data level), through the real apply and real
 * SQLite.
 *
 * The server serves `group_bans` only for the groups the caller owns or
 * administers and names them in `group_ban_lists`. The device then:
 *  - replaces what it holds of a named group with the list, and follows the
 *    group's admins' topic;
 *  - for a group of the page NOT named (a member's, or one it was demoted from),
 *    holds nothing: the rows and the topic's cursor go;
 *  - changes nothing when the page carries no `group_bans` (the server could
 *    not read them: "not read" is not "nobody is banned").
 *
 * RULE FOR THIS FILE: every assertion traces to that.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { GroupBanRepository, groupAdminsTopic } from "@/data/repositories/GroupBanRepository";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import {
  applyBackfillPage,
  newHeldRows,
  type BackfillPage,
} from "@/infrastructure/sync/backfillSnapshot";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const USER = "user-1";
const ADMINNED = "conv-admin";
const MEMBERED = "conv-member";
const ASKED_LATER = "2999-01-01T00:00:00.000Z";
const BAN = (conv: string, user: string, seq: number) => ({
  conversation_id: conv,
  user_id: user,
  banned_by: "user-9",
  banned_at: 1760000000000,
  server_seq: seq,
});

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

const infra = () =>
  ({
    db: f.db,
    conversationRepo: new ConversationRepository(f.db as never),
    syncStateRepo: new SyncStateRepository(f.db as never),
    groupBanRepo: new GroupBanRepository(f.db as never),
    syncEngine: { subscribeTopic: () => undefined },
    emitter: { emit: () => undefined, emitImmediate: () => undefined },
  }) as never;

const page = (over: Partial<BackfillPage> = {}) =>
  ({
    conversations: [
      { conversation_id: ADMINNED, conversation_type: "GROUP" },
      { conversation_id: MEMBERED, conversation_type: "GROUP" },
    ],
    cursor: null,
    ...over,
  }) as never;
const apply = (p: never) => applyBackfillPage(p, infra(), USER, ASKED_LATER, newHeldRows());
const bans = () =>
  f.raw.prepare(`SELECT conversation_id, user_id, server_seq FROM group_bans ORDER BY 1, 2`).all();
const cursors = () =>
  (
    f.raw
      .prepare(`SELECT topic FROM local_sync_state WHERE topic LIKE 'group/%' ORDER BY 1`)
      .all() as { topic: string }[]
  ).map(r => r.topic);

describe("the snapshot's ban lists", () => {
  it("replace an administered group's list and follow its admins' topic", async () => {
    f.raw.prepare(`INSERT INTO group_bans VALUES (?, 'stale', 'user-9', 1, 2)`).run(ADMINNED);

    await apply(
      page({
        group_bans: [BAN(ADMINNED, "banned-1", 7)],
        group_ban_lists: [ADMINNED],
      }),
    );

    expect(bans()).toEqual([{ conversation_id: ADMINNED, user_id: "banned-1", server_seq: 7 }]);
    expect(cursors()).toEqual([groupAdminsTopic(ADMINNED)]);
  });

  it("an administered group that bans nobody states an empty list", async () => {
    f.raw.prepare(`INSERT INTO group_bans VALUES (?, 'gone', 'user-9', 1, 2)`).run(ADMINNED);
    await apply(page({ group_bans: [], group_ban_lists: [ADMINNED] }));
    expect(bans()).toEqual([]);
  });

  it("hold nothing for a group the caller does not administer: the rows and the cursor go", async () => {
    f.raw.prepare(`INSERT INTO group_bans VALUES (?, 'leftover', 'user-9', 1, 2)`).run(MEMBERED);
    f.raw
      .prepare(`INSERT INTO local_sync_state (topic, last_seq) VALUES (?, 3)`)
      .run(groupAdminsTopic(MEMBERED));

    await apply(page({ group_bans: [], group_ban_lists: [ADMINNED] }));

    // MUTATION: the page applied only where the server stated a list — a demoted
    // admin's device keeps the bans it can no longer be served.
    expect(bans()).toEqual([]);
    expect(cursors()).toEqual([groupAdminsTopic(ADMINNED)]);
  });

  it("a page that carries no list changes nothing: not read is not nobody banned", async () => {
    f.raw.prepare(`INSERT INTO group_bans VALUES (?, 'kept', 'user-9', 1, 2)`).run(ADMINNED);
    f.raw
      .prepare(`INSERT INTO local_sync_state (topic, last_seq) VALUES (?, 3)`)
      .run(groupAdminsTopic(ADMINNED));

    await apply(page());

    // MUTATION: an absent list read as an empty one — a failed read forgets every ban.
    expect(bans()).toEqual([{ conversation_id: ADMINNED, user_id: "kept", server_seq: 2 }]);
    expect(cursors()).toEqual([groupAdminsTopic(ADMINNED)]);
  });
});
