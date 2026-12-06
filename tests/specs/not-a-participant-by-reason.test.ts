/**
 * A write into a conversation refused because its author is no accepted member
 * converges the same way whichever side of the commit refused it: the pre-commit read says "not a participant" in words, the commit's
 * guard (oramahost/memberguard.go) by its reason `not_a_participant`. Either
 * one marks this user left locally.
 *
 * RULE FOR THIS FILE: each case traces to that decision.
 */
const mockMarkLeft = jest.fn(async () => undefined);
const mockEndExceptions = jest.fn(async () => undefined);
const INFRA = {
  db: { runInTransaction: async (fn: (tx: unknown) => Promise<void>) => fn({ marker: "tx" }) },
  participantRepo: { markLeftLocal: (...args: unknown[]) => mockMarkLeft(...(args as [])) },
};

jest.mock("@/shared/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => INFRA }));
jest.mock("@/infrastructure/sync/deviceOnlyConversation", () => ({
  ...jest.requireActual("@/infrastructure/sync/deviceOnlyConversation"),
  // These specs run on a fake infra; the guard has its own spec (device-only-compensation-guard).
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
  endExceptionsOfLeftMember: (...args: unknown[]) => mockEndExceptions(...(args as [])),
}));

import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";

const refused = (over: { message: string; reason?: string }) => ({
  op: "message.create",
  code: "AUTH_FORBIDDEN",
  conversationId: "conv-1",
  outboxId: "ob-1",
  ...over,
});

beforeEach(() => {
  mockMarkLeft.mockClear();
  mockEndExceptions.mockClear();
});

describe("a member write refused because the author is not a member", () => {
  it("converges on the commit's reason, whose message is the reason itself", async () => {
    await handleOutboxOpFailed(
      refused({ message: "not_a_participant", reason: "not_a_participant" }),
    );

    // MUTATION: the reason not read — a refusal from the guard (a removal that
    // landed between the read and the commit) leaves the group showing.
    expect(mockMarkLeft).toHaveBeenCalledWith("conv-1", "me-1", expect.any(String), {
      marker: "tx",
    });
  });

  it("converges on the pre-commit read's words, as before", async () => {
    await handleOutboxOpFailed(refused({ message: "not a participant of this conversation" }));
    expect(mockMarkLeft).toHaveBeenCalledTimes(1);
  });

  it("leaves alone a block refusal of the same code", async () => {
    await handleOutboxOpFailed(refused({ message: "BLOCKED_BY_THEM", reason: "BLOCKED_BY_THEM" }));
    expect(mockMarkLeft).not.toHaveBeenCalled();
  });
});
