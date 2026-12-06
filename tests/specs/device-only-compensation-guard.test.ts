/**
 * A server outcome must never take a member out of a conversation that exists on devices only
 * (seq_domain 'author'; an owner lost their own group to the
 * compensation of a refused server op), and the decisions that keep a device-only conversation
 * away from the server read the WRITE connection.
 *
 *   1. one guard at the compensation layer (handlers + the participants reconcile);
 *   2. the disabled `reconcileMembership` reads server conversations only;
 *   3. the device-only / private-group decision reads fresh, and the two predicates agree;
 *   4. the open-time key reconcile is not asked for a device-only conversation;
 *   5. the chat's empty state does not wait on a topic a device-only conversation has not got.
 *
 * RULE FOR THIS FILE: each case names the mutation that fails it.
 */
import { readFileSync } from "fs";
import { join } from "path";

const mockReconcile = jest.fn(async () => undefined);
const mockMarkLeft = jest.fn(async () => undefined);
let mockInfra: unknown;

jest.mock("@/shared/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => mockInfra }));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: (...a: unknown[]) => mockReconcile(...(a as [])),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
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

import { logger } from "@/infrastructure/logger";
import {
  freshReader,
  isDeviceOnlyConversation,
  refusesServerOpForDeviceOnly,
} from "@/infrastructure/sync/deviceOnlyConversation";
import {
  handleFailedParticipantOp,
  handleOutboxOpFailed,
} from "@/presentation/hooks/useOutboxFailureHandler";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

// The real module is mocked above for the handlers; the reconcile under test is the real one.
const actual = jest.requireActual<typeof import("@/infrastructure/sync/reconcileConversations")>(
  "@/infrastructure/sync/reconcileConversations",
);

const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");

let f: LocalDbFixture;
let errorLog: jest.SpyInstance;
beforeEach(async () => {
  f = await makeLocalDb();
  errorLog = jest.spyOn(logger, "error").mockImplementation(() => {});
  mockReconcile.mockClear();
  mockMarkLeft.mockClear();
  mockInfra = {
    db: f.db,
    participantRepo: { markLeftLocal: mockMarkLeft },
  };
});
afterEach(async () => {
  errorLog.mockRestore();
  await f.close();
});

const conv = (id: string, type: string, domain: "server" | "author", model: string | null) =>
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, seq_domain, crypto_model)
       VALUES (?, ?, 'ACTIVE', 'me', 't', 't', ?, ?)`,
    )
    .run(id, type, domain, model);
const member = (id: string) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at)
       VALUES (?, ?, 'me', 'OWNER', 't')`,
    )
    .run(`p-${id}`, id);

const failed = (op: string, over: Record<string, unknown> = {}) =>
  ({
    op,
    code: "AUTH_FORBIDDEN",
    message: "not a participant of this conversation",
    reason: "not_a_participant",
    exhausted: false,
    conversationId: "grp",
    outboxId: "ob-1",
    ...over,
  }) as never;

describe("1. one guard at the compensation layer", () => {
  beforeEach(() => {
    conv("grp", "GROUP", "author", "sender-keys");
    conv("pub", "GROUP", "server", "archive");
  });

  it("names a server outcome for a device-only conversation, by op, and decides on the write connection", async () => {
    expect(await refusesServerOpForDeviceOnly(() => f.db, "participant.remove", "grp")).toBe(true);
    expect(errorLog).toHaveBeenCalledWith(
      "outbox.server_op_for_device_only_conversation",
      expect.anything(),
      { op: "participant.remove", conversationId: "grp" },
    );
    // MUTATION: no log — the bug that sent a server op is invisible.
    expect(await refusesServerOpForDeviceOnly(() => f.db, "participant.remove", "pub")).toBe(false);
    expect(await refusesServerOpForDeviceOnly(() => f.db, "participant.remove", "missing")).toBe(
      false,
    );
    expect(await refusesServerOpForDeviceOnly(() => f.db, "participant.remove", null)).toBe(false);
  });

  it.each([
    ["a member write: not a participant", failed("message.create")],
    ["a participant op", failed("participant.remove", { code: "VALIDATION_FAILED" })],
    ["a block op", failed("block.group", { code: "CONFLICT", message: "x", reason: null })],
    ["a join-request op", failed("join-request.approve", { code: "NOT_FOUND" })],
  ])("%s: a device-only group is not touched", async (_n, event) => {
    // MUTATION: the guard removed from handleOutboxOpFailed — markLeftLocal / reconcile run.
    await handleOutboxOpFailed(event);
    expect(mockMarkLeft).not.toHaveBeenCalled();
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      "outbox.server_op_for_device_only_conversation",
      expect.anything(),
      expect.objectContaining({ conversationId: "grp" }),
    );
  });

  it("the two handlers are guarded on their own, called directly", async () => {
    // MUTATION: the guard removed from handleFailedParticipantOp — the reconcile runs.
    await handleFailedParticipantOp(failed("participant.remove", { code: "VALIDATION_FAILED" }));
    expect(mockReconcile).not.toHaveBeenCalled();
    const src = read("src/presentation/hooks/useOutboxFailureHandler.ts");
    const notAParticipant = src.slice(
      src.indexOf("async function handleNotAParticipant"),
      src.indexOf("async function handleFullGroupAccept"),
    );
    // MUTATION: the guard removed from handleNotAParticipant.
    expect(notAParticipant).toMatch(/if \(\s*await refusesServerOpForDeviceOnly\(/);
    expect(notAParticipant.indexOf("refusesServerOpForDeviceOnly(")).toBeLessThan(
      notAParticipant.indexOf("markLeftLocal"),
    );
  });

  it("a server conversation still converges, and a deposit op is not this guard's business", async () => {
    await handleOutboxOpFailed(failed("message.create", { conversationId: "pub" }));
    // MUTATION: the guard answers true for everything — a server group is never converged.
    expect(mockMarkLeft).toHaveBeenCalledTimes(1);
    await handleOutboxOpFailed(failed("grp.send", { conversationId: "grp" }));
    expect(errorLog).not.toHaveBeenCalledWith(
      "outbox.server_op_for_device_only_conversation",
      expect.anything(),
      expect.objectContaining({ op: "grp.send" }),
    );
  });

  describe("the participants reconcile", () => {
    const infraFor = (invoke: jest.Mock) => ({
      rpc: { invoke },
      db: f.db,
      participantRepo: {
        findFresh: async () => ({ server_seq: 1 }),
        find: async () => ({ left_at: null, server_seq: 1 }),
        markLeftLocal: mockMarkLeft,
      },
      conversationRepo: {
        findById: async () => ({ conversation_type: "GROUP" }),
      },
      emitter: { emit: () => undefined },
    });

    it("asks the server nothing and converges nothing for a device-only conversation", async () => {
      const invoke = jest.fn(async () => {
        throw Object.assign(new Error("not a participant"), {
          code: "AUTH_FORBIDDEN",
          reason: "not_a_participant",
        });
      });
      await actual.reconcileConversationParticipants(infraFor(invoke) as never, "grp");
      // MUTATION: the guard removed — the snapshot is asked and the refusal marks the owner left.
      expect(invoke).not.toHaveBeenCalled();
      expect(mockMarkLeft).not.toHaveBeenCalled();
    });

    it("still asks the server for a server conversation", async () => {
      const invoke = jest.fn(async () => {
        throw Object.assign(new Error("forbidden"), { code: "AUTH_FORBIDDEN" });
      });
      await actual.reconcileConversationParticipants(infraFor(invoke) as never, "pub");
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it("the convergence of a refusal is guarded on its own", () => {
      const src = read("src/infrastructure/sync/reconcileConversations.ts");
      const body = src.slice(src.indexOf("async function convergeRefusedMembership"));
      // MUTATION: the guard removed from convergeRefusedMembership.
      expect(body.slice(0, body.indexOf("runInTransaction"))).toMatch(
        /if \(\s*await refusesServerOpForDeviceOnly\(/,
      );
    });
  });
});

describe("2. the disabled reconcileMembership reads server conversations only", () => {
  const run = async (serverSet: string[]) => {
    const outbox = new OutboxRepository(f.db as never, "me");
    await actual.reconcileMembership({
      rpc: { invoke: async () => ({ conversation_ids: serverSet }) },
      db: f.db,
      outboxRepo: outbox,
      participantRepo: { markLeftLocal: mockMarkLeft },
      emitter: { emit: () => undefined },
    } as never);
    return (
      f.raw.prepare(`SELECT conversation_id, op FROM outbox`).all() as Array<{
        conversation_id: string;
        op: string;
      }>
    ).map(r => `${r.op}:${r.conversation_id}`);
  };

  it("never evicts a DM, a private group or a room as stale", async () => {
    conv("dm", "DIRECT", "author", "unknown");
    conv("grp", "GROUP", "author", "sender-keys");
    conv("room", "CHANNEL", "author", "sender-keys");
    conv("pub", "GROUP", "server", "archive");
    for (const id of ["dm", "grp", "room", "pub"]) member(id);
    f.raw.exec(
      `INSERT INTO group_rooms (conversation_id, parent_group_id, name, created_by, created_at) VALUES ('room', 'grp', 'r', 'me', 't')`,
    );
    await run(["something-else"]);
    // MUTATION: `seq_domain = 'server'` dropped from the stale query — dm, grp and room are marked left.
    expect(mockMarkLeft.mock.calls.map(c => (c as unknown[])[0])).toEqual(["pub"]);
  });

  it("never sends a delete or a leave converge for a device-only conversation", async () => {
    conv("dm", "DIRECT", "author", "unknown");
    conv("grp", "GROUP", "author", "sender-keys");
    conv("pub", "GROUP", "server", "archive");
    for (const id of ["dm", "grp", "pub"]) {
      member(id);
      f.raw
        .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE conversation_id = ?`)
        .run(id);
    }
    // MUTATION: `seq_domain = 'server'` dropped from the converge query — dm and grp get ops.
    expect(await run(["dm", "grp", "pub"])).toEqual(["participant.remove:pub"]);
  });

  it("says so where the disabled call is documented", () => {
    const src = read("src/infrastructure/sync/reconcileConversations.ts");
    expect((src.match(/seq_domain = 'server'/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});

describe("3. the device-only and private-group decisions read fresh, and agree", () => {
  it("freshReader asks the write connection, never `get`", async () => {
    const stale = {
      get: jest.fn(async () => ({ conversation_id: "g", seq_domain: "server" })),
      getFresh: jest.fn(async () => ({ conversation_id: "g", seq_domain: "author" })),
    };
    // MUTATION: freshReader over `get` — a group that just landed reads as a server conversation.
    expect(await isDeviceOnlyConversation(freshReader(stale as never), "g")).toBe(true);
    expect(stale.get).not.toHaveBeenCalled();
    expect(await isDeviceOnlyConversation(stale as never, "g")).toBe(false);
  });

  it("the screens, hooks and the reaction use case read the private-group kind fresh", () => {
    const files = [
      "src/core/use-cases/messages/reactions.ts",
      "src/presentation/hooks/useConversation.ts",
      "src/presentation/hooks/useMessageRequests.ts",
      "src/presentation/hooks/useGroupBans.ts",
      "src/presentation/hooks/useGroupMembers.ts",
      "src/features/profile/screens/GroupProfileScreen.tsx",
      "src/features/profile/hooks/useMemberAdminGate.ts",
    ];
    for (const p of files) {
      const src = read(p);
      // MUTATION: one of them back on `infra.db` — the read connection's lag decides the kind.
      expect(src).toContain("isPrivateGroupIn(freshReader(");
      expect(src).not.toMatch(/isPrivateGroupIn\((?!freshReader|q,)[a-zA-Z.()]*db,/);
    }
    for (const p of [
      "src/presentation/hooks/useMessages.ts",
      "src/presentation/hooks/useGroupState.ts",
      "src/features/groups/services/recordMembershipChange.ts",
    ]) {
      expect(read(p)).toContain("isDeviceOnlyConversation(freshReader(");
    }
  });

  it("isPrivateGroupIn and isDeviceOnlyConversation agree on every row a writer makes", async () => {
    // Every writer of a private group sets BOTH columns (the log's projection, for the group
    // and its rooms); a public group is 'archive' + 'server'; a DM is 'author' and no group.
    conv("g", "GROUP", "author", "sender-keys");
    conv("r", "CHANNEL", "author", "sender-keys");
    conv("pub", "GROUP", "server", "archive");
    conv("dm", "DIRECT", "author", "unknown");
    for (const id of ["g", "r", "pub", "dm"]) {
      const deviceOnly = await isDeviceOnlyConversation(freshReader(f.db), id);
      const privateGroup = await isPrivateGroupIn(freshReader(f.db), id);
      expect(privateGroup).toBe(deviceOnly && id !== "dm");
    }
    // MUTATION: a writer that sets one column and not the other — the predicates disagree.
    const projection = read("src/infrastructure/grouplog/projection.ts");
    expect(projection.match(/'sender-keys', 'author'\)/g)).toHaveLength(2);
  });
});

describe("4. the open-time key reconcile is not asked for a device-only conversation", () => {
  it("is requested inside the answer that subscribes the topic, never before it", () => {
    const src = read("src/features/chats/hooks/useChatSubscriptions.ts");
    // MUTATION: `infra.requestKeyReconcile(...)` back at effect level — the drain ignores it, noise remains.
    expect(src.match(/requestKeyReconcile\(/g)).toHaveLength(1);
    const helper = src.indexOf("function requestOpenReconcile");
    const body = src.slice(helper, src.indexOf("export function useChatSubscriptions"));
    expect(body).toContain("infra.requestKeyReconcile(conversationId)");
    for (const [subscribe, kind] of [
      ["subscribeTopic(conversationTopic", "conversation"],
      ["subscribeTopic(roomTopic", "room"],
    ]) {
      const at = src.indexOf(subscribe);
      const guard = src.lastIndexOf('seqDomainOf(conv) === "author")) return;', at);
      const ask = src.indexOf(`requestOpenReconcile(infra!, `, at);
      expect(guard).toBeGreaterThan(-1);
      expect(ask).toBeGreaterThan(at);
      expect(src.slice(ask, ask + 80)).toContain(`"${kind}"`);
    }
  });
});

describe("5. the chat's empty state", () => {
  it("does not wait on a topic a device-only conversation has not got, and reads its kind again when the row lands", () => {
    const src = read("src/features/chats/screens/ChatScreen.tsx");
    // MUTATION: `seqDomain === "author"` out of emptyIsKnown — the skeleton never ends.
    expect(src).toContain(
      'const emptyIsKnown = topicSynced || creationUnsettled || seqDomain === "author";',
    );
    const block = src.slice(
      src.indexOf("const [seqDomain, setSeqDomain]"),
      src.indexOf("const emptyIsKnown"),
    );
    // MUTATION: read once, on the connection that lags — a group landing while the chat is open stays `null`.
    expect(block).toContain("freshReader(topicInfra.db)");
    expect(block).toContain("conversation_meta_changed:${effectiveConversationId}");
  });
});
