/**
 * A member admitted into a public group asks for the keys of its ROOMS, not
 * only the group's.
 *
 * The admitting device queues one archive hand-over row per conversation it
 * admits the newcomer to: the group and each room (archive-key-handover-one-row).
 * The shares then wait in the server's mailbox until the newcomer's device runs
 * the archive reconcile for that conversation (`archivekey.fetch-shares`). The
 * server's `archive-key.delivered` is ephemeral and goes to `conversation/<room>`,
 * a topic the newcomer is not subscribed to until it opens the room — so without
 * a reconcile recorded at the admission, a room's key is fetched only when the
 * room is opened or a room message arrives that cannot be opened.
 *
 * Driven here exactly as the server delivers an admission to the newcomer's feed
 * (oh.MirrorIntoRooms, owed copies ordered by part): the membership event
 * (part ""), each room's `conversation.created` (part "1"), each room's
 * `room.created` (part "2"), then the group's snapshot. The membership event
 * comes FIRST, so a reconcile for the rooms cannot be decided at the membership
 * event from the rooms held then: none is held yet on a first admission. The
 * real apply handlers, the real repositories, real SQLite; the reconcile queue
 * is a recorder (`enqueueKeyReconcile` is pure intent, drained after settle).
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  applyMessageRequestAccepted,
  applyParticipantUpserted,
  applyRoomCreated,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { applyConversationUpserted } from "@/infrastructure/sync/applyHandlers/conversations";
import { senderKeyReconcileGate } from "@/infrastructure/sync/senderKeyReconcileGate";

const ME = "me";
const OWNER = "owner";
const GROUP = "g1";
const ROOMS = [
  { room_id: "room-a", conversation_id: "rc-a", name: "a", seq: 5 },
  { room_id: "room-b", conversation_id: "rc-b", name: "b", seq: 7 },
];
// The admission's seq on the group topic; the rooms were announced before it.
const ADMISSION_SEQ = 41;
const T0 = "2026-11-01T10:00:00.000Z";
const T1 = "2026-11-03T10:00:00.000Z";

let f: LocalDbFixture;
let asked: string[];
let feedSeq: number;

beforeEach(async () => {
  f = await makeLocalDb();
  asked = [];
  feedSeq = 100;
});
afterEach(() => f.close());

function deps() {
  return {
    roomRepo: new GroupRoomRepository(f.db as never),
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    selfUserId: () => ME,
    noteConversationAuthorized: () => undefined,
    enqueueKeyReconcile: (id: string) => void asked.push(id),
  } as never;
}

/** One copy on this account's feed, applied in its own transaction like a sync page's event. */
async function onFeed(
  type: string,
  handler: (d: never) => (data: never, tx: never, event: never) => Promise<void>,
  data: Record<string, unknown>,
) {
  const event = { topic: `user/${ME}/feed`, seq: ++feedSeq, type } as never;
  await f.db.runInTransaction(tx => handler(deps())(data as never, tx as never, event));
}

/** The group as this device holds it while its request / invitation is pending. */
function seedPendingGroup(how: "request" | "invitation") {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, crypto_model, server_seq)
       VALUES (?, 'GROUP', 'group', ?, ?, ?, 'archive', 30)`,
    )
    .run(GROUP, OWNER, T0, T0);
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, invited_by, requested_by, server_seq)
       VALUES (?, ?, ?, 'MEMBER', 'PENDING', ?, ?, ?, 35)`,
    )
    .run(
      `${GROUP}:${ME}`,
      GROUP,
      ME,
      T0,
      how === "invitation" ? OWNER : null,
      how === "request" ? ME : null,
    );
}

/** oh.ParticipantJSON of a row the server wrote ACCEPTED. */
function acceptedRow(conversationId: string, joinSeq: number, seq: number) {
  return {
    participant_id: `${conversationId}:${ME}`,
    conversation_id: conversationId,
    user_id: ME,
    role: "MEMBER",
    acceptance_status: "ACCEPTED",
    joined_at: T1,
    left_at: null,
    invited_by: null,
    requested_by: null,
    join_seq: joinSeq,
    server_seq: seq,
  };
}

/** What MirrorIntoRooms owes the newcomer's feed, in the order of its parts. */
async function roomCopies() {
  for (const r of ROOMS) {
    await onFeed("conversation.created", applyConversationUpserted as never, {
      conversation_id: r.conversation_id,
      conversation_type: "CHANNEL",
      name: r.name,
      created_by: OWNER,
      created_at: T0,
      updated_at: T0,
      crypto_model: "archive",
      // The room topic's seq announcing this member.
      server_seq: 12,
      participants: [acceptedRow(r.conversation_id, 11, 12)],
    });
  }
  for (const r of ROOMS) {
    await onFeed("room.created", applyRoomCreated as never, {
      room_id: r.room_id,
      parent_group_id: GROUP,
      conversation_id: r.conversation_id,
      name: r.name,
      emoji: null,
      description: null,
      sort_order: 0,
      is_default: 0,
      created_by: OWNER,
      created_at: T0,
      // The room's own version on the parent's axis, older than the admission.
      server_seq: r.seq,
    });
  }
}

async function groupSnapshot() {
  await onFeed("conversation.updated", applyConversationUpserted as never, {
    conversation_id: GROUP,
    conversation_type: "GROUP",
    name: "group",
    created_by: OWNER,
    created_at: T0,
    updated_at: T1,
    crypto_model: "archive",
    server_seq: ADMISSION_SEQ,
  });
}

const roomIds = ROOMS.map(r => r.conversation_id);

describe("an admission asks for the keys of the group's rooms", () => {
  it("a join approval (join-request.approved-self) records a reconcile for the group and every room", async () => {
    seedPendingGroup("request");
    await onFeed(
      "join-request.approved-self",
      applyParticipantUpserted as never,
      acceptedRow(GROUP, ADMISSION_SEQ - 1, ADMISSION_SEQ),
    );
    await roomCopies();
    await groupSnapshot();

    // The rooms landed (the copies were applied, not refused).
    const held = f.raw
      .prepare(`SELECT conversation_id FROM group_rooms WHERE parent_group_id = ? ORDER BY room_id`)
      .all(GROUP) as { conversation_id: string }[];
    expect(held.map(r => r.conversation_id)).toEqual(roomIds);

    // MUTATION: dropping the room reconcile recorded for a room that existed
    // before this member's admission (the room copy's seq at or below the
    // member's join floor) leaves only the group asked for, and this fails.
    expect(new Set(asked)).toEqual(new Set([GROUP, ...roomIds]));
    // And the drain will act on each: the gate it reads finds a server-confirmed
    // membership of every room, so no reconcile waits for an event that has come.
    for (const id of [GROUP, ...roomIds]) {
      expect(
        await senderKeyReconcileGate({ get: (sql, args) => f.db.getFresh(sql, args) }, id, ME),
      ).toEqual({ start: true });
    }
  });

  it("an accepted invitation (message-request.accepted) records a reconcile for the group and every room", async () => {
    seedPendingGroup("invitation");
    await onFeed(
      "message-request.accepted",
      applyMessageRequestAccepted as never,
      acceptedRow(GROUP, ADMISSION_SEQ - 1, ADMISSION_SEQ),
    );
    await roomCopies();
    await groupSnapshot();

    expect(new Set(asked)).toEqual(new Set([GROUP, ...roomIds]));
  });
});

describe("the cost bound stands", () => {
  it("a room someone else creates after this account's admission asks for nothing", async () => {
    seedPendingGroup("request");
    await onFeed(
      "join-request.approved-self",
      applyParticipantUpserted as never,
      acceptedRow(GROUP, ADMISSION_SEQ - 1, ADMISSION_SEQ),
    );
    asked = [];
    // room-create, later: the room's conversation and the room, at a parent
    // seq above this member's join floor.
    await onFeed("conversation.created", applyConversationUpserted as never, {
      conversation_id: "rc-new",
      conversation_type: "CHANNEL",
      name: "new",
      created_by: OWNER,
      created_at: T1,
      updated_at: T1,
      crypto_model: "archive",
      server_seq: 1,
      participants: [acceptedRow("rc-new", 0, 1)],
    });
    await onFeed("room.created", applyRoomCreated as never, {
      room_id: "room-new",
      parent_group_id: GROUP,
      conversation_id: "rc-new",
      name: "new",
      emoji: null,
      description: null,
      sort_order: 2,
      is_default: 0,
      created_by: OWNER,
      created_at: T1,
      server_seq: ADMISSION_SEQ + 9,
    });

    expect(asked).toEqual([]);
  });
});
