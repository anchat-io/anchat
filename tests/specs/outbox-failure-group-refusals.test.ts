/**
 * The user is told, by name, when the server refuses a group action — and the device still converges.
 *
 * - participant.promote / .demote refused AUTH_FORBIDDEN (only the owner changes
 *   admin roles, #1): an alert (GRP-021) and the participants reconcile, which
 *   puts the role back as the server holds it.
 * - participant.add refused TIER_GATE (the group is full on its owner's plan,
 *   #2): an alert (GRP-022) and the reconcile, which takes the invited members
 *   back. The screen said "added" when the write was queued; this says it was not.
 * - conversation.update refused for a fact of its own: a taken slug, a
 *   right this account no longer has, a tier gate, anything else — each its own
 *   alert; none silent. A stale write is not here (it converges, says nothing:
 *   tests/specs/stale-write-not-told.test.ts), nor is an exhausted one.
 *
 * RULE FOR THIS FILE: each case traces to those decisions.
 */
const mockAlert = jest.fn();
const mockReconcile = jest.fn(async () => undefined);
const mockRollbackAccept = jest.fn(async () => undefined);
const INFRA = {
  marker: "infra",
  db: { marker: "db" },
  outboxRepo: {
    findById: async () => ({
      payload: JSON.stringify({ conversation_id: "conv-1", user_id: "me-1" }),
    }),
  },
};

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
jest.mock("@/features/subscription", () => ({
  subscriptionService: { peekTier: () => "FREE" },
}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({}));
jest.mock("@/core/use-cases/conversations/rollbackRefusedGroupAccept", () => ({
  rollbackRefusedGroupAccept: (...args: unknown[]) => mockRollbackAccept(...(args as [])),
}));

import {
  handleFailedParticipantOp,
  handleOutboxOpFailed,
} from "@/presentation/hooks/useOutboxFailureHandler";

const failed = (over: Record<string, unknown> = {}) => ({
  op: "participant.promote",
  code: "AUTH_FORBIDDEN",
  message: "only OWNER can promote",
  conversationId: "conv-1",
  outboxId: "ob-1",
  ...over,
});

beforeEach(() => {
  mockAlert.mockClear();
  mockReconcile.mockClear();
  mockRollbackAccept.mockClear();
});

describe("#1: a promotion or demotion the server refused", () => {
  it.each(["participant.promote", "participant.demote"])(
    "%s: tells the user why, with its support code, and reconciles the roles",
    async op => {
      await handleFailedParticipantOp(failed({ op }));

      // MUTATION: the branch dropped — the role snaps back with no word.
      expect(mockAlert).toHaveBeenCalledTimes(1);
      const [title, body] = mockAlert.mock.calls[0] as [string, string];
      expect(title).toBe("Couldn't change the role");
      expect(body).toBe(
        "Only the group's owner can make someone an admin or take admin away, so the change was undone. (GRP-021)",
      );
      // MUTATION: the reconcile skipped after the alert — the role this device
      // wrote ahead of the server stays.
      expect(mockReconcile).toHaveBeenCalledWith(INFRA, "conv-1");
    },
  );

  it("says nothing for another refusal of the same op, and still reconciles", async () => {
    // The target is FREE: a tier gate the modal already explains.
    await handleFailedParticipantOp(failed({ code: "TIER_GATE" }));
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it("says nothing for AUTH_FORBIDDEN on an op that is not a role change", async () => {
    await handleFailedParticipantOp(failed({ op: "join-request.approve" }));
    expect(mockAlert).not.toHaveBeenCalled();
  });
});

describe("#2: an admission the server refused for the group's size", () => {
  it("tells the user nobody was added, naming the cap, and reconciles", async () => {
    await handleFailedParticipantOp(
      failed({
        op: "participant.add",
        code: "TIER_GATE",
        message: "Free-tier groups are limited to 5 members",
      }),
    );

    // MUTATION: the branch dropped — the members vanish from the list after the
    // screen said "added", and nothing says why.
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const [title, body] = mockAlert.mock.calls[0] as [string, string];
    expect(title).toBe("Group is full");
    expect(body).toBe(
      "This group is full: its owner's plan allows 5 members, you included. Nobody was added. (GRP-022)",
    );
    expect(mockReconcile).toHaveBeenCalledWith(INFRA, "conv-1");
  });

  it("another refusal of participant.add keeps its own handling", async () => {
    await handleFailedParticipantOp(failed({ op: "participant.add", code: "VALIDATION_FAILED" }));
    expect(mockAlert).not.toHaveBeenCalled();
  });
});

describe("a group edit the server refused", () => {
  const update = (over: Record<string, unknown> = {}) =>
    failed({ op: "conversation.update", code: "CONFLICT", reason: "slug_taken", ...over });
  const alerted = () => mockAlert.mock.calls.map(c => `${c[0]} | ${c[1]}`);

  it("a taken slug is its own alert, GRP-024", async () => {
    await handleOutboxOpFailed(update());

    // MUTATION: the conversation.update branch dropped — the old link comes back
    // (or does not) with no word.
    expect(alerted()).toEqual([
      "Group link taken | That group link is already taken, so the old link is back. Choose another. (GRP-024)",
    ]);
  });

  it("a CONFLICT for another reason is not told as a taken link", async () => {
    await handleOutboxOpFailed(update({ reason: "avatar_not_owned" }));
    expect(alerted()).toEqual([
      "Couldn't update the group | The group couldn't be updated, so it is back as it was. (GRP-023)",
    ]);
  });

  it("a right this account no longer has is GRP-025", async () => {
    await handleOutboxOpFailed(update({ code: "AUTH_FORBIDDEN", reason: "not_an_admin" }));
    expect(alerted()).toEqual([
      "Couldn't update the group | You can no longer make this change to the group, so it is back as it was. (GRP-025)",
    ]);
  });

  it("a tier gate says what is locked, with the upgrade copy; VIP-only is its own", async () => {
    await handleOutboxOpFailed(update({ code: "TIER_GATE", reason: "free_limits" }));
    await handleOutboxOpFailed(update({ code: "TIER_GATE", reason: "vip_only_needs_vip" }));
    expect(alerted()).toEqual([
      expect.stringContaining("Upgrade to manage this group"),
      expect.stringContaining("Upgrade to make a group VIP-only"),
    ]);
  });

  it("group_changed (the state its gates judged moved) is the plain named refusal, not an upgrade", async () => {
    await handleOutboxOpFailed(update({ code: "TIER_GATE", reason: "group_changed" }));
    expect(alerted()).toEqual([expect.stringContaining("(GRP-023)")]);
  });

  it("every other refusal is named too: nothing is silent", async () => {
    await handleOutboxOpFailed(update({ code: "VALIDATION_FAILED", reason: "invalid_slug" }));
    await handleOutboxOpFailed(update({ code: "NOT_FOUND", reason: undefined }));
    expect(alerted()).toHaveLength(2);
    expect(alerted().every(a => a.includes("(GRP-023)"))).toBe(true);
  });

  it("a stale write converges without a word, and an exhausted one compensates nothing", async () => {
    await handleOutboxOpFailed(update({ reason: "stale_write" }));
    await handleOutboxOpFailed(
      update({ exhausted: true, code: "SERVER_ERROR", reason: undefined }),
    );
    // MUTATION: the branch placed before the stale / exhausted checks.
    expect(mockAlert).not.toHaveBeenCalled();
  });
});

// An invitation takes no seat, so the cap is held where one is
// taken — an approval and an accept are refused TIER_GATE when the group is full.
describe("an approval or an accept the server refused for the group's size", () => {
  it("an approval tells the admin nobody was added, and reconciles", async () => {
    await handleFailedParticipantOp(
      failed({ op: "join-request.approve", code: "TIER_GATE", reason: "group_full" }),
    );

    // MUTATION: the branch only for participant.add — the request snaps back
    // to pending with no word.
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0]?.[0]).toBe("Group is full");
    expect(mockReconcile).toHaveBeenCalledWith(INFRA, "conv-1");
  });

  it("an accept undoes its own writes and tells the invitee the invitation stands", async () => {
    await handleOutboxOpFailed(
      failed({ op: "message-request.accept", code: "TIER_GATE", reason: "group_full" }),
    );

    // MUTATION: the accept left to the participants reconcile, which the server
    // answers "not a participant" for a pending member — the group shows as
    // joined until the next send is refused.
    expect(mockRollbackAccept).toHaveBeenCalledWith("conv-1", "me-1", { db: INFRA.db });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const [title, body] = mockAlert.mock.calls[0] as [string, string];
    expect(title).toBe("Group is full");
    expect(body).toBe(
      "This group is full: its owner's plan allows 5 members. You weren't added; the invitation is still there. (GRP-031)",
    );
  });
});

// A public group holds up to 1024 accepted members, a
// ceiling no plan lifts — the server's CONFLICT group_max_members, told by its
// own words (GRP-043) and never with an upgrade.
describe("an admission, an approval or an accept refused at a public group's ceiling", () => {
  it.each(["participant.add", "join-request.approve"])(
    "%s tells the admin the ceiling, offers no upgrade, and reconciles",
    async op => {
      await handleFailedParticipantOp(
        failed({ op, code: "CONFLICT", reason: "group_max_members" }),
      );

      // MUTATION: the plan's words (GRP-022, "its owner's plan allows 5") for a 1024 ceiling.
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(mockAlert.mock.calls[0]).toEqual([
        "Group is full",
        "This group is full: a public group holds up to 1024 members. Nobody was added. (GRP-043)",
      ]);
      expect(mockReconcile).toHaveBeenCalledWith(INFRA, "conv-1");
    },
  );

  it("an accept undoes its own writes and says the ceiling, the invitation standing", async () => {
    await handleOutboxOpFailed(
      failed({ op: "message-request.accept", code: "CONFLICT", reason: "group_max_members" }),
    );

    // MUTATION: left to the participants reconcile — the group shows as joined.
    expect(mockRollbackAccept).toHaveBeenCalledWith("conv-1", "me-1", { db: INFRA.db });
    expect(mockAlert.mock.calls[0]).toEqual([
      "Group is full",
      "This group is full: a public group holds up to 1024 members. You weren't added; the invitation is still there. (GRP-043)",
    ]);
  });
});

// An admission whose link kept adding a current member, signed again
// until it gave up, is told by its own words (GRP-044) — never as a lost race.
describe("an admission whose link added a current member", () => {
  it.each(["participant.add", "join-request.approve"])(
    "%s tells the admin someone was already a member, and reconciles",
    async op => {
      await handleFailedParticipantOp(
        failed({ op, code: "CONFLICT", reason: "link_adds_current_member" }),
      );

      // MUTATION: the lost-race words (GRP-011) for a member the group holds.
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(mockAlert.mock.calls[0]).toEqual([
        "Couldn't add to the group",
        "Someone you added is already a member, so nobody was added. Check the members and try again. (GRP-044)",
      ]);
      expect(mockReconcile).toHaveBeenCalledWith(INFRA, "conv-1");
    },
  );
});

// The stored object refused by the server's measurement is a file not
// stored, told as such (UPL-010), for a group's registration and a DM's claim.
describe("a stored file the server refused for what it measured", () => {
  it.each([
    ["attachment.upload-meta", "stored_size_differs"],
    ["attachment.upload-meta", "file_not_stored"],
    ["attachment.claim", "stored_size_differs"],
    ["attachment.claim", "file_not_stored"],
    ["attachment.claim", "reservation_expired"],
  ])("%s refused %s says the file was not stored", async (op, reason) => {
    await handleOutboxOpFailed(failed({ op, code: "CONFLICT", reason }));
    // MUTATION: the new reasons left out — the message shows sent and nobody can open it.
    expect(mockAlert.mock.calls[0]).toEqual([
      "File not stored",
      "A file you sent was not stored, so it cannot be opened. Send it again. (UPL-010)",
    ]);
  });
});
