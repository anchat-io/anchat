/**
 * A member who learns a group from a snapshot ends with the Ghost Trail
 * visibility of one who received every live event.
 *
 * `conversation_participants.ghost_trail_exempt` is what the member list and the
 * mention picker read to show a Ghost Trail member who lifted it for the
 * conversation. It used to be written by ONE path, the
 * `participant.ghost-trail-exempt-changed` event; every other writer of the row
 * (the backfill snapshot, the admission snapshot, the participants reconcile)
 * left it at 0, and a device whose cursor was seeded past that event never saw
 * it. The writers now carry the server's flag, and each owes what the live apply
 * owes (the rule: "Every path that writes … rows"): the flag follows the
 * membership's seq, a revoke is as real as a grant, and an older answer never
 * replaces a newer one.
 *
 * RULE FOR THIS FILE: every assertion traces to that, on real local SQLite.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ConversationBackgroundRepository } from "@/data/repositories/ConversationBackgroundRepository";
import { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import {
  applyConversationUpserted,
  applyParticipantGhostTrailExemptChanged,
} from "@/infrastructure/sync/applyHandlers/conversations";
import {
  applyParticipantsAdded,
  applyParticipantUpserted,
  toParticipantRow,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { applyBackfillPage, newHeldRows } from "@/infrastructure/sync/backfillSnapshot";
import { reconcileConversationParticipants } from "@/infrastructure/sync/reconcileConversations";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const CONV = "g1";
const BOB = "bob"; // the viewer: a device that learns the group from a snapshot
const ANN = "ann"; // a Ghost Trail member who lifted it for this group
const T = "2026-10-01T10:00:00.000Z";
const ASKED_LATER = "2999-01-01T00:00:00.000Z";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(CONV, BOB);
});
afterEach(async () => {
  await f.close();
});

const participants = () => new ConversationParticipantRepository(f.db as never);

/** A participant row as the server holds it (`SELECT p.*`) and a snapshot lists it. */
const serverRow = (user: string, ghost: number | undefined, seq: number, over = {}) => ({
  participant_id: `${CONV}:${user}`,
  conversation_id: CONV,
  user_id: user,
  role: "MEMBER",
  acceptance_status: "ACCEPTED",
  joined_at: T,
  left_at: null,
  invited_by: null,
  requested_by: null,
  ...(ghost === undefined ? {} : { ghost_trail_exempt: ghost }),
  server_seq: seq,
  ...over,
});

/** What this device already holds of a member. */
const seed = (user: string, over: { ghost?: number; seq?: number | null; left?: boolean } = {}) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq, ghost_trail_exempt)
       VALUES (?, ?, ?, 'MEMBER', 't', ?, 'ACCEPTED', ?, ?)`,
    )
    .run(
      `${CONV}:${user}`,
      CONV,
      user,
      over.left ? T : null,
      over.seq === undefined ? 5 : over.seq,
      over.ghost ?? 0,
    );

const stored = (user: string) =>
  f.raw
    .prepare(
      `SELECT ghost_trail_exempt AS ghost, server_seq AS seq, left_at FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CONV, user) as { ghost: number; seq: number | null; left_at: string | null } | undefined;

const infra = () =>
  ({
    db: f.db,
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: participants(),
    syncStateRepo: new SyncStateRepository(f.db as never),
    folderRepo: new ConversationFolderRepository(),
    backgroundRepo: new ConversationBackgroundRepository(f.db as never),
    syncEngine: { subscribeTopic: () => undefined },
    emitter: { emit: () => undefined, emitImmediate: () => undefined },
  }) as never;

/** Page 1 of a backfill: the group, and these rows as its participants. */
const backfill = (rows: Record<string, unknown>[]) =>
  applyBackfillPage(
    {
      cursor: 1,
      conversations: [{ conversation_id: CONV, conversation_type: "GROUP", server_seq: 41 }],
      participants: rows,
    } as never,
    infra(),
    BOB,
    ASKED_LATER,
    newHeldRows(),
  );

describe("the backfill snapshot carries the flag", () => {
  it("a device that holds no row learns who lifted Ghost Trail, and who did not", async () => {
    await backfill([serverRow(BOB, 0, 3), serverRow(ANN, 1, 5)]);

    // MUTATION: the flag not written - the new member (or device) keeps hiding
    // the excepted member from its member list and mention picker for good.
    expect(stored(ANN)?.ghost).toBe(1);
    expect(stored(BOB)?.ghost).toBe(0);
  });

  it("takes a grant this device never heard of, on the membership it holds", async () => {
    seed(ANN, { ghost: 0, seq: 5 });

    // The grant does not move the row's seq: equal seqs are the usual case.
    await backfill([serverRow(ANN, 1, 5)]);

    expect(stored(ANN)?.ghost).toBe(1);
  });

  it("takes a revoke it never heard of, as it takes a grant", async () => {
    seed(ANN, { ghost: 1, seq: 5 });

    await backfill([serverRow(ANN, 0, 5)]);

    // MUTATION: the snapshot may only turn the flag on - a member who took the
    // exception back stays shown on a device that was away past the 7-day feed.
    expect(stored(ANN)?.ghost).toBe(0);
  });

  it("a later state of the membership brings the flag it has (a rejoin ends the exception)", async () => {
    seed(ANN, { ghost: 1, seq: 5 });

    await backfill([serverRow(ANN, 0, 9)]);

    expect(stored(ANN)).toMatchObject({ ghost: 0, seq: 9 });
  });

  it("puts back no answer older than the one this device applied", async () => {
    seed(ANN, { ghost: 1, seq: 9 });
    seed(BOB, { ghost: 1, seq: 9 });

    // Rows as the server held them before the membership change this device has.
    await backfill([serverRow(ANN, 0, 5), serverRow(BOB, 0, 5)]);
    expect(stored(ANN)).toMatchObject({ ghost: 1, seq: 9 });

    // And the other way: an older grant does not re-flag a newer 0.
    await f.db.runInTransaction(tx =>
      tx.execute(
        `UPDATE conversation_participants SET ghost_trail_exempt = 0, server_seq = 12 WHERE user_id = ?`,
        [ANN],
      ),
    );
    await backfill([serverRow(ANN, 1, 5)]);
    // MUTATION: the seq comparison dropped - a stale page overwrites a newer flag.
    expect(stored(ANN)).toMatchObject({ ghost: 0, seq: 12 });
  });

  it("does not flag a member this device knows has left since", async () => {
    seed(ANN, { ghost: 0, seq: 9, left: true });

    await backfill([serverRow(ANN, 1, 5)]);

    expect(stored(ANN)).toMatchObject({ ghost: 0, seq: 9 });
    expect(stored(ANN)?.left_at).not.toBeNull();
  });

  it("does not flag a member this device holds as gone at the very seq the snapshot lists", async () => {
    // The seq alone cannot tell: equal seqs are 'the same state', and the row
    // this device holds says the member left.
    seed(ANN, { ghost: 0, seq: 5, left: true });

    await backfill([serverRow(ANN, 1, 5)]);

    // MUTATION: the left_at condition dropped - a departed member is flagged.
    expect(stored(ANN)).toMatchObject({ ghost: 0, seq: 5 });
    expect(stored(ANN)?.left_at).not.toBeNull();
  });

  it("a row without the flag is malformed, never 'nobody lifted it'", async () => {
    await expect(backfill([serverRow(ANN, undefined, 5)])).rejects.toThrow(
      /carries no ghost_trail_exempt/,
    );

    expect(stored(ANN)).toBeUndefined();
  });
});

describe("the payloads that are a whole copy of the row carry the flag", () => {
  const event = (seq: number, topic = `conversation/${CONV}`) =>
    ({ seq, topic, type: "x" }) as never;
  const upserted = () =>
    applyParticipantUpserted({
      participantRepo: participants(),
      userRepo: { upsertFromSync: async () => undefined },
      enqueueKeyReconcile: () => undefined,
      noteConversationAuthorized: () => undefined,
      selfUserId: () => "someone-else",
    } as never);
  const ghostEvent = (exempt: number, seq: number) =>
    f.db.runInTransaction(tx =>
      applyParticipantGhostTrailExemptChanged({ participantRepo: participants() } as never)(
        { conversation_id: CONV, user_id: ANN, ghost_trail_exempt: exempt, server_seq: seq },
        tx,
        event(seq),
      ),
    );
  const roleChange = (seq: number, ghost?: number) =>
    f.db.runInTransaction(tx =>
      upserted()(
        {
          ...serverRow(ANN, ghost, seq, { role: "ADMIN" }),
        },
        tx,
        event(seq),
      ),
    );

  it("reads the flag as the number it is, and an absent key as 'not said'", () => {
    expect(toParticipantRow(serverRow(ANN, 1, 5), event(5)).ghost_trail_exempt).toBe(1);
    expect(toParticipantRow(serverRow(ANN, 0, 5), event(5)).ghost_trail_exempt).toBe(0);
    // Two facts, two representations: not said is not 0.
    expect(toParticipantRow(serverRow(ANN, undefined, 5), event(5)).ghost_trail_exempt).toBeNull();
  });

  it("an admission snapshot hands the new member the excepted member's flag", async () => {
    await f.db.runInTransaction(tx =>
      applyConversationUpserted({
        conversationRepo: new ConversationRepository(f.db as never),
        participantRepo: participants(),
        userRepo: { upsertFromSync: async () => undefined },
        selfUserId: () => BOB,
      } as never)(
        {
          conversation_id: CONV,
          conversation_type: "GROUP",
          server_seq: 40,
          participants: [
            { ...serverRow(ANN, 1, 0), server_seq: undefined },
            { ...serverRow(BOB, 0, 0), server_seq: undefined },
          ],
          user_profiles: [],
        },
        tx,
        { topic: `user/${BOB}/feed`, seq: 12, type: "conversation.created" } as never,
      ),
    );

    // MUTATION: the key not read from the payload - the member admitted after
    // the grant never learns it (the ticket's new-member case).
    expect(stored(ANN)).toMatchObject({ ghost: 1, seq: 40 });
    expect(stored(BOB)?.ghost).toBe(0);
  });

  it("an admission snapshot over a row this device holds states the newer flag", async () => {
    seed(ANN, { ghost: 0, seq: 5 });

    await f.db.runInTransaction(tx =>
      applyParticipantsAdded({
        participantRepo: participants(),
        userRepo: { upsertFromSync: async () => undefined },
        enqueueKeyReconcile: () => undefined,
      } as never)({ conversation_id: CONV, participants: [serverRow(ANN, 1, 40)] }, tx, event(40)),
    );

    expect(stored(ANN)).toMatchObject({ ghost: 1, seq: 40 });
  });

  it("a second copy of an older role change does not take back a grant that followed it", async () => {
    seed(ANN, { ghost: 0, seq: 5 });
    await roleChange(6, 0); // the conversation topic's copy
    await ghostEvent(1, 7); // the grant, after it
    expect(stored(ANN)).toMatchObject({ ghost: 1, seq: 6 });

    await roleChange(6, 0); // the same change again, from the member's feed

    // MUTATION: the flag taken on an equal seq - the duplicate (a payload built
    // before the grant) puts the 0 back and the member disappears again.
    expect(stored(ANN)?.ghost).toBe(1);
  });

  it("a strictly newer state of the row states its flag, a rejoin's 0 included", async () => {
    seed(ANN, { ghost: 1, seq: 5 });

    await roleChange(9, 0);

    expect(stored(ANN)).toMatchObject({ ghost: 0, seq: 9 });
  });

  it("a payload that does not say keeps what is stored", async () => {
    seed(ANN, { ghost: 1, seq: 5 });

    await roleChange(9, undefined);

    expect(stored(ANN)).toMatchObject({ ghost: 1, seq: 9 });
  });

  it("still applies its own event as before: a grant older than the row is refused, a revoke never", async () => {
    seed(ANN, { ghost: 0, seq: 10 });
    await ghostEvent(1, 8);
    expect(stored(ANN)?.ghost).toBe(0);

    await ghostEvent(1, 11);
    expect(stored(ANN)?.ghost).toBe(1);
    await ghostEvent(0, 3);
    expect(stored(ANN)?.ghost).toBe(0);
  });
});

describe("the participants reconcile overwrites the row with the server's flag", () => {
  const reconcile = (rows: Record<string, unknown>[]) =>
    reconcileConversationParticipants(
      {
        rpc: { invoke: async () => ({ participants: rows, created_by: BOB, owner_seq: 41 }) },
        participantRepo: participants(),
        conversationRepo: new ConversationRepository(f.db as never),
        db: f.db,
        emitter: { emit: () => undefined },
      } as never,
      CONV,
    );

  it("takes a grant and a revoke verbatim, whatever the local flag was", async () => {
    seed(ANN, { ghost: 0, seq: 5 });
    seed(BOB, { ghost: 1, seq: 5 });

    await reconcile([serverRow(ANN, 1, 5), serverRow(BOB, 0, 5, { role: "OWNER" })]);

    // MUTATION: the flag left out of the overwrite - a dead op's compensation
    // restores the roles and leaves the member list as wrong as it was.
    expect(stored(ANN)?.ghost).toBe(1);
    expect(stored(BOB)?.ghost).toBe(0);
  });

  it("a snapshot that does not say it is an error, and nothing is written", async () => {
    seed(ANN, { ghost: 1, seq: 5 });

    await expect(reconcile([serverRow(ANN, undefined, 5)])).rejects.toThrow(
      /without ghost_trail_exempt/,
    );

    expect(stored(ANN)?.ghost).toBe(1);
  });
});
