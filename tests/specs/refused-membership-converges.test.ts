/**
 * A group the server no longer counts this account in, which the device still
 * holds as its own (seen in device logs): the departure never reached
 * the device, so the purge of retired signed prekeys was refused "not a
 * participant" on every run, and the group stayed in the chat list. The
 * server's refusal by name sends the group to its own reconcile, and that
 * reconcile's own refusal — by name — converges the row.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));

import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { reconcileConversationParticipants } from "@/infrastructure/sync/reconcileConversations";
import { RpcError } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const GROUP = "g-1";
const ROOM = "r-1";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  for (const [id, type] of [
    [GROUP, "GROUP"],
    [ROOM, "CHANNEL"],
  ] as const) {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, ?, 'ACTIVE', 'owner', 't', 't')`,
      )
      .run(id, type);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
         VALUES (?, ?, 'me', 'MEMBER', 't', NULL, 'ACCEPTED', 7)`,
      )
      .run(`${id}:me`, id);
  }
});
afterEach(async () => {
  await f.close();
});

const leftAt = (conversationId: string) =>
  (
    f.raw
      .prepare(
        `SELECT left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = 'me'`,
      )
      .get(conversationId) as { left_at: string | null }
  ).left_at;

const refusal = (details?: Record<string, unknown>) =>
  new RpcError({
    code: "AUTH_FORBIDDEN",
    message: "not a participant of this conversation",
    details,
  });

function infraRefusing(err: unknown, meanwhile?: () => void) {
  const emitted: string[] = [];
  return {
    infra: {
      rpc: {
        invoke: async () => {
          meanwhile?.();
          throw err;
        },
      },
      participantRepo: new ConversationParticipantRepository(f.db as never),
      conversationRepo: new ConversationRepository(f.db as never),
      db: f.db,
      emitter: { emit: (topic: string) => emitted.push(topic) },
    } as never,
    emitted,
  };
}

describe("reconcileConversationParticipants: refused by name", () => {
  it("a group the server says this account is not in is left here", async () => {
    const h = infraRefusing(refusal({ reason: "not_a_participant" }));

    await reconcileConversationParticipants(h.infra, GROUP);

    // MUTATION: the refusal returned quietly as before — the stale group stays
    // listed, and every share pull of it is refused for ever.
    expect(leftAt(GROUP)).not.toBeNull();
    expect(h.emitted).toContain("conversations_changed");
  });

  it("a room is never left on its own refusal: its group answers for it", async () => {
    const h = infraRefusing(refusal({ reason: "not_a_participant" }));

    await reconcileConversationParticipants(h.infra, ROOM);

    // MUTATION: converging without the GROUP check evicts a room held through
    // its parent group, which has no participant row of its own on the server.
    expect(leftAt(ROOM)).toBeNull();
  });

  it("the words without the reason converge nothing", async () => {
    const h = infraRefusing(refusal());

    await reconcileConversationParticipants(h.infra, GROUP);

    expect(leftAt(GROUP)).toBeNull();
  });

  it("a re-admission applied while the question was out is not undone", async () => {
    const h = infraRefusing(refusal({ reason: "not_a_participant" }), () =>
      f.raw
        .prepare(
          `UPDATE conversation_participants SET server_seq = 9 WHERE conversation_id = ? AND user_id = 'me'`,
        )
        .run(GROUP),
    );

    await reconcileConversationParticipants(h.infra, GROUP);

    // MUTATION: converging without comparing the row's seq to the one read
    // before the question signs a just re-admitted member out.
    expect(leftAt(GROUP)).toBeNull();
  });

  it("any other error is thrown as it came", async () => {
    const err = new RpcError({ code: "STORAGE_ERROR", message: "participant lookup failed" });
    const h = infraRefusing(err);

    await expect(reconcileConversationParticipants(h.infra, GROUP)).rejects.toBe(err);
    expect(leftAt(GROUP)).toBeNull();
  });
});
