/**
 * A write the server refused as stale is told to nobody and compensated by
 * nothing.
 *
 * The refusal means another device of the account — or another admin — decided
 * the same value later than this device knew; the flusher has brought this
 * device to the server's value (outbox-version.test.ts). A per-op compensation
 * would restore what this device held BEFORE its decision, which is older
 * still, and an alert would call a converged value a failure. The REAL
 * handleOutboxOpFailed; every compensation it could reach reaches for the
 * infra, which is counted here.
 */
const mockAlert = jest.fn();
const mockInfraReads = jest.fn();
const mockRefusedBlock = jest.fn();
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  // Recorded, and an infra with nothing in it: a compensation that runs fails
  // inside its own catch, which logs.
  getLocalFirstInfra: () => {
    mockInfraReads();
    return {};
  },
}));
// The device-only guard reads no infra here: what is counted is what a compensation reads.
jest.mock("@/infrastructure/sync/deviceOnlyConversation", () => ({
  ...jest.requireActual("@/infrastructure/sync/deviceOnlyConversation"),
  refusesServerOpForDeviceOnly: async () => false,
}));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: () => {
    throw new Error("a stale write's failure reconciled");
  },
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({
  tellClockAheadOnce: jest.fn(),
}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({
  handleRefusedBlock: (...args: unknown[]) => mockRefusedBlock(...args),
  onGroupBlockKeptMembership: () => () => {},
}));

import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { STALE_WRITE, VERSIONED_OPS } from "@/infrastructure/sync/outboxVersion";
import { isBlockOp } from "@/core/use-cases/blocks/blockOps";
import { isGroupBanOp } from "@/data/repositories/GroupBanRepository";

it("no judged op's stale refusal alerts or compensates", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    // participant.promote and room.update each have a compensation of their
    // own (a reconcile, a restore) — a stale write must reach neither.
    // A block is the one exception, and it tells nobody either: see below.
    // A block and a ban are the two values with something of their own to give
    // back on a stale refusal (the device's intent row);
    // each has its own case below, and neither alerts.
    for (const op of [...VERSIONED_OPS].filter(o => !isBlockOp(o) && !isGroupBanOp(o))) {
      await handleOutboxOpFailed({
        op,
        code: "CONFLICT",
        message: "stale_write",
        reason: STALE_WRITE,
        conversationId: "c1",
        outboxId: `o-${op}`,
      });
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // MUTATION: the stale branch dropped — an alert, or a rollback/reconcile
  // reaching for the infra (an unhandled rejection here).
  expect(mockAlert).not.toHaveBeenCalled();
  expect(mockInfraReads).not.toHaveBeenCalled();
  expect(mockRefusedBlock).not.toHaveBeenCalled();
  expect(unhandled).toEqual([]);
});

// A block is the state of a pair: the device's own unanswered block is its
// intent, and a refused one must be taken back and the pair read from the server (the blocks
// reconcile) — which tells nobody: it brings the screen to the value every device shows.
it("a block op's stale refusal is handed to the block's own convergence, and alerts nobody", async () => {
  mockRefusedBlock.mockClear();
  mockAlert.mockClear();
  for (const op of [...VERSIONED_OPS].filter(isBlockOp)) {
    await handleOutboxOpFailed({
      op,
      code: "CONFLICT",
      message: "stale_write",
      reason: STALE_WRITE,
      conversationId: null,
      outboxId: `o-${op}`,
    });
  }
  // MUTATION: the stale branch returning before the block's convergence — the intent stays.
  // A person block is no server op, nor a person's calls blocked: a group's two.
  expect(mockRefusedBlock).toHaveBeenCalledTimes(2);
  expect(mockAlert).not.toHaveBeenCalled();
});

// A ban is the state of a (group, person) pair too: the intent row this device
// wrote ahead of the server is taken back, the server's list arrives with the admins' topic —
// and nobody is told: the screen comes to the value every admin's device shows.
it("a ban op's stale refusal takes back the device's own intent, and alerts nobody", async () => {
  mockAlert.mockClear();
  mockInfraReads.mockClear();
  const errors = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const op of [...VERSIONED_OPS].filter(isGroupBanOp)) {
      await handleOutboxOpFailed({
        op,
        code: "CONFLICT",
        message: "stale_write",
        reason: STALE_WRITE,
        conversationId: "c1",
        outboxId: `o-${op}`,
      });
    }
  } finally {
    errors.mockRestore();
  }
  // MUTATION: the stale branch returning before the ban's convergence — the intent stays.
  expect([...VERSIONED_OPS].filter(isGroupBanOp).sort()).toEqual(["group.ban", "group.unban"]);
  expect(mockInfraReads).toHaveBeenCalled();
  // MUTATION: the ban's refusal alert raised for a stale refusal.
  expect(mockAlert).not.toHaveBeenCalled();
});

it("another refusal of a judged op is still compensated: the branch is the reason, not the op", async () => {
  mockInfraReads.mockClear();
  const errors = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    // A room delete refused for a reason of its own reaches the room's own
    // compensation (restoreRefusedRoomDelete), which asks for the infra.
    await handleOutboxOpFailed({
      op: "room.delete",
      code: "AUTH_FORBIDDEN",
      message: "only OWNER or ADMIN can delete rooms",
      reason: null,
      conversationId: "c1",
      outboxId: "o-room",
    });
  } finally {
    errors.mockRestore();
  }
  // MUTATION: every refusal taken for a stale one.
  expect(mockInfraReads).toHaveBeenCalled();
});
