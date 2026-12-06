/**
 * The user is told when the server refuses an admin's removal of the group's
 * owner (part 2) — and the device still converges on the
 * server's participants.
 *
 * The refusal is terminal for the outbox (tests/specs/owner-not-removable.test.ts);
 * this is the handler that hears it (useOutboxFailureHandler →
 * handleFailedParticipantOp). RULE FOR THIS FILE: each case traces to that decision.
 */
const mockAlert = jest.fn();
const mockReconcile = jest.fn(async () => undefined);
const INFRA = { marker: "infra" };

jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => INFRA }));
jest.mock("@/infrastructure/sync/deviceOnlyConversation", () => ({
  ...jest.requireActual("@/infrastructure/sync/deviceOnlyConversation"),
  // These specs run on a fake infra; the guard has its own spec (device-only-compensation-guard).
  refusesServerOpForDeviceOnly: async () => false,
}));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: (...args: unknown[]) => mockReconcile(...(args as [])),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "admin-1" }) },
}));

// The handler's module imports the whole app around it; none of it runs here.
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({}));

import { handleFailedParticipantOp } from "@/presentation/hooks/useOutboxFailureHandler";
import { OWNER_NOT_REMOVABLE } from "@/domain/group/owner";

const failed = (over: Record<string, unknown> = {}) => ({
  op: "participant.remove",
  code: "AUTH_FORBIDDEN",
  message: "the owner leaves only by a hand-over",
  reason: OWNER_NOT_REMOVABLE,
  conversationId: "conv-1",
  outboxId: "ob-1",
  ...over,
});

beforeEach(() => {
  mockAlert.mockClear();
  mockReconcile.mockClear();
});

describe("a removal of the owner the server refused", () => {
  it("tells the user why nothing was removed, with its support code, and reconciles", async () => {
    await handleFailedParticipantOp(failed());

    // MUTATION: the branch dropped — the member vanishes from the screen and
    // comes back with no word, the only sign a refusal happened.
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const [title, body] = mockAlert.mock.calls[0] as [string, string];
    expect(title).toBe("Couldn't remove the member");
    expect(body).toBe(
      "The group's owner can't be removed. They leave by handing the group over. (GRP-018)",
    );
    // MUTATION: the reconcile skipped after the alert — the optimistic local
    // removal stays, a member gone here the server still holds.
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(mockReconcile).toHaveBeenCalledWith(INFRA, "conv-1");
  });

  it("says nothing for the same op refused for another reason, and still reconciles", async () => {
    await handleFailedParticipantOp(failed({ reason: "something_else" }));

    // MUTATION: the alert keyed on the op and the code alone.
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it("says nothing for the reason on another op", async () => {
    await handleFailedParticipantOp(failed({ op: "join-request.approve" }));

    expect(mockAlert).not.toHaveBeenCalled();
  });
});
