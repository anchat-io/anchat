/**
 * Per-handler behaviour.
 *
 * The companion file, apply-handlers-contract.test.ts, holds the STRUCTURE
 * every handler must have. This one holds the BEHAVIOUR that specific handlers
 * must have — and only where a shipped bug says what it is.
 *
 * RULE FOR THIS FILE: each test names the ticket whose fix it pins. If a case
 * cannot be traced to a bug or to an invariant the source states in a comment,
 * it does not belong here — a test written by reading the code back is the code
 * in a second syntax, and it freezes today's behaviour, mistakes included.
 */
import {
  applyMessageNew,
  applyMessageDeleted,
  applyMessagesDeleted,
  applyParticipantSeenCursorAdvanced,
} from "@/infrastructure/sync/applyHandlers/messages";
import { applyConversationOwnerChanged } from "@/infrastructure/sync/applyHandlers/conversations";
import {
  applyMessageRequestAccepted,
  applyRoomDeleted,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { makeDeps, makeTx, makeEvent, makeData, type Call } from "../helpers/applyHarness";

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "debug").mockImplementation(() => {});
});

/** isUserPurged reads `SELECT user_id FROM purged_users WHERE user_id = ?`. */
const PURGED = { purged_users: { user_id: "user-1" } };

const names = (calls: Call[]) => calls.map(c => `${c.target}.${c.method}`);

describe("vanish tombstone", () => {
  it("skips the WHOLE message handler for a purged sender, attachments included", async () => {
    const { deps, calls } = makeDeps();
    const tx = makeTx(PURGED);

    await applyMessageNew(deps as never)(makeData(), tx, makeEvent());

    // The message repo guards itself, but the attachment loop does NOT — and
    // message_attachments has no user column, so purgeUserLocally cannot find
    // rows it leaves behind. Skipping the whole handler is what prevents
    // orphans that survive the purge they were supposed to be erased by.
    expect(calls).toEqual([]);
    expect(tx.executed).toEqual([]);
    expect(tx.emitted).toEqual([]);
  });

  it("applies normally when the sender is not purged", async () => {
    const { deps, calls } = makeDeps();
    const tx = makeTx();

    await applyMessageNew(deps as never)(makeData(), tx, makeEvent());

    // The contrast is the point: without it the test above would pass even if
    // the handler were broken for everyone.
    expect(names(calls)).toContain("messageRepo.upsertFromSync");
    expect(tx.emitted.map(e => e.topic)).toContain("conversations_changed");
  });
});

describe("pin cascade on delete", () => {
  it("unpins a deleted message", async () => {
    const { deps, calls } = makeDeps();

    await applyMessageDeleted(deps as never)(makeData(), makeTx(), makeEvent());

    // Mirrors the server-side DELETE in message-delete. Without it the pinned
    // strip keeps a row pointing at a tombstone.
    expect(names(calls)).toContain("messagePinRepo.deleteFromSync");
  });

  it("unpins EVERY message in a bulk delete, not just the first", async () => {
    const { deps, calls } = makeDeps();

    await applyMessagesDeleted(deps as never)(
      makeData({ message_ids: ["m1", "m2", "m3"] }),
      makeTx(),
      makeEvent(),
    );

    const unpins = calls.filter(
      c => c.method === "deleteFromSync" && c.target === "messagePinRepo",
    );
    expect(unpins).toHaveLength(3);
    expect(unpins.map(c => c.args[1])).toEqual(["m1", "m2", "m3"]);
  });
});

describe("ownership transfer", () => {
  it("demotes the old owner to MEMBER BEFORE marking them left", async () => {
    const { deps, calls } = makeDeps({
      "participantRepo.find": { participant_id: "part-old" },
    });

    await applyConversationOwnerChanged(deps as never)(makeData(), makeTx(), makeEvent());

    // The demotion is a seq-guarded role write: find the one that
    // makes the old owner a MEMBER.
    const demote = calls.findIndex(
      c => c.method === "updateRoleFromSync" && c.args[1] === "user-1" && c.args[2] === "MEMBER",
    );
    const left = calls.findIndex(c => c.method === "markLeftLocal");

    // Order is the whole fix. markLeftLocal only sets left_at; if the role were
    // still OWNER, a later re-join would keep it (participant-add's ON CONFLICT
    // preserves the existing role) and the former owner would silently be owner
    // again.
    expect(demote).toBeGreaterThanOrEqual(0);
    expect(left).toBeGreaterThan(demote);
  });
});

describe("seen cursors are per-device state", () => {
  it("mirrors an advance for THIS user", async () => {
    const { deps, calls } = makeDeps();

    await applyParticipantSeenCursorAdvanced(deps as never)(
      makeData({ user_id: "user-1" }), // makeDeps' selfUserId() returns "user-1"
      makeTx(),
      makeEvent(),
    );

    expect(names(calls)).toContain("participantRepo.advanceSeenCursors");
  });

  it("ignores another user's advance", async () => {
    const { deps, calls } = makeDeps();

    await applyParticipantSeenCursorAdvanced(deps as never)(
      makeData({ user_id: "somebody-else" }),
      makeTx(),
      makeEvent(),
    );

    // The event rides a shared topic, so everyone sees everyone's. Applying a
    // peer's cursor would mark THEIR read position as ours and silently clear
    // our own unread reactions/mentions.
    expect(names(calls)).not.toContain("participantRepo.advanceSeenCursors");
  });
});

describe("room delete mirrors the server's three writes", () => {
  const EVENT = {
    room_id: "room-1",
    parent_group_id: "group-1",
    conversation_id: "conv-room-1",
    server_timestamp: 1_700_000_000_000,
  };

  it("tombstones the room's conversation and marks self left, not just the room row", async () => {
    // serverless/room-delete performs three writes: DELETE group_rooms, UPDATE
    // conversations to DELETED, UPDATE conversation_participants left_at. The
    // handler used to do only the first, leaving a conversations row with
    // deleted_at IS NULL that every current reader happens to route around.
    const { deps, calls } = makeDeps({
      "roomRepo.findById": { room_id: "room-1", conversation_id: "conv-room-1" },
    });

    await applyRoomDeleted(deps as never)(EVENT, makeTx(), makeEvent());

    expect(names(calls)).toEqual(
      expect.arrayContaining([
        "roomRepo.deleteFromSync",
        "conversationRepo.markDeletedLocal",
        "participantRepo.markLeftLocal",
      ]),
    );
    // The conversation the room IS, as the delete names it.
    const tombstone = calls.find(c => c.method === "markDeletedLocal");
    expect(tombstone?.args[0]).toBe("conv-room-1");
    // server_timestamp, not the device clock: the server committed the delete.
    expect(tombstone?.args[1]).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("reads the room INSIDE the transaction", async () => {
    // A room created and deleted within one sync batch shares a transaction,
    // and the read connection sees only committed rows — so a top-level read
    // would find nothing and silently skip the tombstone.
    const { deps, calls } = makeDeps({
      "roomRepo.findById": { room_id: "room-1", conversation_id: "conv-room-1" },
    });
    const tx = makeTx();

    await applyRoomDeleted(deps as never)(EVENT, tx, makeEvent());

    const read = calls.find(c => c.method === "findById");
    expect(read?.args[1]).toBe(tx);
  });

  it("ends the room's conversation even when the room was never synced here", async () => {
    // The delete names the conversation the room is: a device
    // that never held the room still ends it, and the room's own tombstone is
    // written (tests/specs/room-tombstone.test.ts).
    const { deps, calls } = makeDeps({ "roomRepo.findById": null });

    await applyRoomDeleted(deps as never)(EVENT, makeTx(), makeEvent());

    expect(names(calls)).toContain("roomRepo.deleteFromSync");
    const tombstone = calls.find(c => c.method === "markDeletedLocal");
    expect(tombstone?.args[0]).toBe("conv-room-1");
  });
});

describe("an accepted message request reaches the chat already open", () => {
  it("tells the open chat its row changed, not only the list", async () => {
    const { deps } = makeDeps();
    const tx = makeTx();

    await applyMessageRequestAccepted(deps as never)(
      makeData({ conversation_id: "conv-1", user_id: "user-2" }),
      tx,
      makeEvent(),
    );

    const topics = tx.emitted.map(e => e.topic);
    expect(tx.executed.some(e => /SET status = 'ACTIVE'/.test(e.sql))).toBe(true);
    // MUTATION: only `conversations_changed` — the sender's open chat kept
    // "Waiting for … to accept" until it was opened again.
    expect(topics).toContain("conversation_meta_changed:conv-1");
    expect(topics).toContain("conversations_changed");
  });
});
