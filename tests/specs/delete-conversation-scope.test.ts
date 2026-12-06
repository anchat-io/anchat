/**
 * `deleteConversation` takes a direct chat or a group, never a room — a room
 * goes with its group, and the server refuses a room's delete (a member's delete of a room fanned `conversation.deleted` to the
 * whole room). The loops that delete "everything" pass rooms by, by the same
 * rule, instead of stopping at the first one.
 */
import { deleteConversation, isDeletedByDeleteConversation } from "@/core/use-cases/conversations";

describe("isDeletedByDeleteConversation", () => {
  it("takes a direct chat and a group, and nothing else", () => {
    expect(isDeletedByDeleteConversation("DIRECT")).toBe(true);
    expect(isDeletedByDeleteConversation("GROUP")).toBe(true);
    expect(isDeletedByDeleteConversation("CHANNEL")).toBe(false);
    expect(isDeletedByDeleteConversation(null)).toBe(false);
  });
});

describe("deleteConversation", () => {
  it("refuses a room, and writes nothing", async () => {
    const enqueue = jest.fn();
    const runInTransaction = jest.fn();
    await expect(
      deleteConversation({ conversationId: "room-1", userId: "me" }, {
        db: { runInTransaction },
        conversationRepo: {
          findById: async () => ({ conversation_id: "room-1", conversation_type: "CHANNEL" }),
        },
        participantRepo: {},
        outbox: { enqueue },
        peerTrust: {},
      } as never),
    ).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(runInTransaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
