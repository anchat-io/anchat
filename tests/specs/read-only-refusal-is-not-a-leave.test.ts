/**
 * A send or an edit the server refused because the room is read only is no
 * membership refusal: the member stays in the room, is offered no "send again"
 * (it would be refused the same way), and reads the room's own sentence.
 *
 * The refusal fed to the phone here is the one the server's SQL builds
 * (tests/vectors/room-posting-ops.json, executed on db/schema.server.sql), so a
 * server that answered AUTH_FORBIDDEN `not_a_participant` instead — the answer
 * that makes a phone leave the conversation — fails this file.
 */
const mockMarkLeft = jest.fn(async () => undefined);
const INFRA = {
  db: { runInTransaction: async (fn: (tx: unknown) => Promise<void>) => fn({ marker: "tx" }) },
  participantRepo: { markLeftLocal: (...args: unknown[]) => mockMarkLeft(...(args as [])) },
};

jest.mock("@/shared/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => INFRA }));
jest.mock("@/infrastructure/sync/deviceOnlyConversation", () => ({
  ...jest.requireActual("@/infrastructure/sync/deviceOnlyConversation"),
  refusesServerOpForDeviceOnly: async () => false,
}));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me-1" }) },
}));
jest.mock("@/features/subscription", () => ({ subscriptionService: { peekTier: () => "FREE" } }));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({}));
jest.mock("@/data/repositories/ConversationPrivacyExceptionRepository", () => ({
  endExceptionsOfLeftMember: async () => undefined,
}));

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";
import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { RpcError } from "@/infrastructure/sync/types";
import { editFailureReasonOfRpc, failureReasonOfRpc } from "@/core/use-cases/messages/queuedSend";
import { REFUSED_ROOM_READ_ONLY, sendAgainOffered, sendActionOf } from "@/shared/sendFailure";
import { editFailureNote, messageFailureNote } from "@/shared/errorMessages";

/** The refusal a member's send into a read-only room is answered, as the server's SQL builds it. */
function serverRefusal(): { code: string; message: string; details: { reason: string } } {
  const vectors = JSON.parse(
    readFileSync(join(__dirname, "..", "vectors", "room-posting-ops.json"), "utf8"),
  ) as { name: string; sql: string; args: unknown[] }[];
  const v = vectors.find(x => x.name === "refusal")!;
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(serverSchemaSql());
    db.exec(`INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at, posting_admins_only)
             VALUES ('room-1', 'room-c', 'g-1', 'Announcements', 'u', 't', 1);
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g-1:user-1', 'g-1', 'user-1', 'MEMBER', 't', 'ACCEPTED');`);
    const row = db.prepare(v.sql).get(...(v.args as never[])) as { answer: string };
    return (JSON.parse(row.answer) as { error: never }).error;
  } finally {
    db.close();
  }
}

beforeEach(() => mockMarkLeft.mockClear());

describe("a send refused because the room is read only", () => {
  const refusal = serverRefusal();
  const err = new RpcError({ ...refusal, code: refusal.code as never, retryable: false });

  test("leaves the membership as it is", async () => {
    await handleOutboxOpFailed({
      op: "message.create",
      code: refusal.code,
      message: refusal.message,
      reason: refusal.details.reason,
      conversationId: "room-c",
      outboxId: "ob-1",
    });

    // MUTATION: the server answers AUTH_FORBIDDEN `not_a_participant` — the
    // phone marks the member left and the room disappears from it.
    expect(mockMarkLeft).not.toHaveBeenCalled();
  });

  test("is stored by its own code, offers no send again, and says the room is read only", () => {
    const reason = failureReasonOfRpc(err);

    expect(reason).toBe(REFUSED_ROOM_READ_ONLY);
    // MUTATION: the code left off the no-resend list — each tap of "send
    // again" makes a new message refused the same way.
    expect(sendAgainOffered(reason)).toBe(false);
    expect(
      sendActionOf({
        client_status: "FAILED",
        client_failed_reason: reason,
        content_type: "TEXT",
        attachment_count: 0,
        is_forwarded: false,
      }),
    ).toBeUndefined();
    // MUTATION: no sentence for it — the red mark with no words.
    expect(messageFailureNote(reason)).toBe("Not sent — this room is read only. (MSG-026)");
  });

  test("an edit refused for it says the edit's own sentence", () => {
    const reason = editFailureReasonOfRpc(err);

    expect(reason).toBe(REFUSED_ROOM_READ_ONLY);
    // MUTATION: the general "the edit wasn't accepted" in its place.
    expect(editFailureNote(reason)).toBe("Not edited — this room is read only. (MSG-027)");
  });
});
