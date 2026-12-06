/**
 * No admin removes a group's OWNER (part 2).
 *
 * The server refuses (serverless/participant-remove, oh.RefuseOwnerRemoval); the
 * client refuses first (removeMember → CANNOT_REMOVE_OWNER) and, when an
 * out-of-date or crafted client gets past that, the refusal is terminal for the
 * outbox and says its reason. Both name the owner the same way: whoever
 * `conversations.created_by` names on the GROUP — never the role string on a
 * participant row, which goes stale.
 *
 * RULE FOR THIS FILE: every case traces to that decision.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "admin-1" }) },
}));

import { removeMember } from "@/core/use-cases/groups";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { groupOwnerId, isGroupOwner, OWNER_NOT_REMOVABLE } from "@/domain/group/owner";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { installGroupFlows } from "@/core/use-cases/groups/groupFlowsRuntime";
import { CONV as PRIVATE_CONV, world } from "../helpers/groupFixtures";
import { heldAs } from "../helpers/privateGroupRuntime";
import { makeTestDb } from "../helpers/sqlite";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const CONV = "conv-1";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
    )
    .run(CONV);
  seed("admin-1", "ADMIN");
  seed("member", "MEMBER");
});
afterEach(async () => {
  await f.close();
});

const seed = (user: string, role: string) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
       VALUES (?, ?, ?, ?, 't', NULL, 'ACCEPTED', 1)`,
    )
    .run(`${CONV}:${user}`, CONV, user, role);

const deps = () =>
  ({
    db: f.db,
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    roomRepo: new GroupRoomRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, "admin-1"),
  }) as never;

const remove = (target: string) =>
  removeMember({ conversationId: CONV, adminUserId: "admin-1", targetUserId: target }, deps());

const queued = () =>
  (f.raw.prepare(`SELECT op FROM outbox WHERE op = 'participant.remove'`).all() as { op: string }[])
    .length;

describe("removeMember names the owner by created_by, like the server", () => {
  it("refuses the owner whose participant row says OWNER, and queues nothing", async () => {
    seed("owner", "OWNER");

    // MUTATION: the guard dropped, or the owner read from target.role.
    await expect(remove("owner")).rejects.toMatchObject({ code: "CANNOT_REMOVE_OWNER" });
    expect(queued()).toBe(0);
  });

  it("refuses the owner whose row has gone stale (MEMBER), which a role check lets through", async () => {
    seed("owner", "MEMBER");

    // MUTATION: `target.role === "OWNER"` — the stale row passes, the server refuses.
    await expect(remove("owner")).rejects.toMatchObject({ code: "CANNOT_REMOVE_OWNER" });
    expect(queued()).toBe(0);
  });

  it("does not take a stale OWNER row for the owner: the server would remove that member", async () => {
    seed("not-the-owner", "OWNER");

    // MUTATION: the identity flipped back to the row's role.
    await expect(remove("not-the-owner")).resolves.toMatchObject({ outboxId: expect.any(String) });
    expect(queued()).toBe(1);
  });

  describe("in a room: the parent group's owner, as the server reads it", () => {
    beforeEach(() => {
      f.raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
           VALUES ('room-1', 'CHANNEL', 'ACTIVE', 'room-maker', 't', 't', 'archive')`,
        )
        .run();
      f.raw
        .prepare(
          `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', ?, 'one', 'room-maker', 't')`,
        )
        .run(CONV);
      for (const [user, role] of [
        ["admin-1", "ADMIN"],
        ["owner", "MEMBER"],
        ["room-maker", "MEMBER"],
      ]) {
        f.raw
          .prepare(
            `INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
             VALUES (?, 'room-1', ?, ?, 't', NULL, 'ACCEPTED', 1)`,
          )
          .run(`room-1:${user}`, user, role);
      }
    });

    const removeFromRoom = (target: string) =>
      removeMember(
        { conversationId: "room-1", adminUserId: "admin-1", targetUserId: target },
        deps(),
      );

    it("refuses the group's owner, whatever their row in the room says, and queues nothing", async () => {
      // MUTATION: the room not resolved to its parent group — the one place the
      // group's rule was not read.
      await expect(removeFromRoom("owner")).rejects.toMatchObject({ code: "CANNOT_REMOVE_OWNER" });
      expect(queued()).toBe(0);
    });

    it("does not take the creator of a room for the owner: only a GROUP has one", async () => {
      // MUTATION: created_by read off the room itself.
      await expect(removeFromRoom("room-maker")).resolves.toMatchObject({
        outboxId: expect.any(String),
      });
      expect(queued()).toBe(1);
    });
  });

  it("still removes a member, queueing participant.remove", async () => {
    await expect(remove("member")).resolves.toMatchObject({ outboxId: expect.any(String) });
    expect(queued()).toBe(1);
  });
});

// A PRIVATE group names its owner in its log's head, not in `created_by`, and the readers'
// rule (`remove` link) refuses the owner's removal by anyone: the author's own device refuses
// it first, by name, and queues nothing.
describe("in a private group: the chain's rule refuses the owner's removal", () => {
  afterEach(() => installGroupFlows(null));

  it.each(["adm", "adm2"])(
    "an admin (%s) cannot remove the owner, and nothing is written",
    async actor => {
      const db = makeTestDb();
      try {
        installGroupFlows(await heldAs(db, actor, world().chain));
        const outboxBefore = db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get();
        const linksBefore = db.raw.prepare(`SELECT COUNT(*) AS n FROM group_log_overlay`).get();
        // MUTATION: the owner clause dropped from the `remove` rule in groupRules.ts.
        await expect(
          removeMember({ conversationId: PRIVATE_CONV, adminUserId: actor, targetUserId: "own" }, {
            db,
          } as never),
        ).rejects.toMatchObject({ reason: "GROUP_CANNOT_REMOVE_OWNER" });
        expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual(outboxBefore);
        expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM group_log_overlay`).get()).toEqual(
          linksBefore,
        );
      } finally {
        db.close();
      }
    },
  );
});

describe("who owns a group is created_by of a GROUP and nothing else", () => {
  it("is the creator of a group, and of no direct chat or room", () => {
    const group = { conversation_type: "GROUP", created_by: "owner" };
    expect(groupOwnerId(group)).toBe("owner");
    expect(isGroupOwner(group, "owner")).toBe(true);
    expect(isGroupOwner(group, "admin-1")).toBe(false);
    for (const type of ["DIRECT", "CHANNEL"]) {
      expect(groupOwnerId({ conversation_type: type, created_by: "owner" })).toBeNull();
      expect(isGroupOwner({ conversation_type: type, created_by: "owner" }, "owner")).toBe(false);
    }
    expect(groupOwnerId(null)).toBeNull();
    expect(isGroupOwner(null, "owner")).toBe(false);
    expect(isGroupOwner(group, null)).toBe(false);
  });
});

describe("the server's refusal of an owner's removal is terminal and says why", () => {
  it("fails the row for good, never retried, with the reason the handler tells the user", async () => {
    const outbox = makeOutbox([
      makeRow({
        op: "participant.remove",
        conversation_id: CONV,
        payload: JSON.stringify({
          conversation_id: CONV,
          admin_user_id: "admin-1",
          target_user_id: "owner",
          removed_at: "t",
        }),
      }),
    ]);
    const { deps: flusherDeps, emitted } = makeDeps(outbox, async () => {
      throw new RpcError({
        code: "AUTH_FORBIDDEN",
        message: "the owner leaves only by a hand-over",
        retryable: false,
        details: { reason: OWNER_NOT_REMOVABLE },
      });
    });
    const flusher = OutboxFlusher.create(flusherDeps as never, {
      maxAttempts: 8,
      kickDebounceMs: 1,
    });
    await flusher.start();
    await new Promise(r => setTimeout(r, 30));
    await flusher.stop();

    // MUTATION: AUTH_FORBIDDEN retried, or its reason dropped on the way to the handler.
    expect(outbox.named("markFailed")).toHaveLength(1);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
    expect(outbox.named("deferRetry")).toHaveLength(0);
    const failed = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({
      op: "participant.remove",
      code: "AUTH_FORBIDDEN",
      reason: OWNER_NOT_REMOVABLE,
      conversationId: CONV,
    });
  });
});
