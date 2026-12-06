/**
 * An invitee who can't be added, on the client.
 *
 * The server refuses a signed `participant.add` whole, with USER_BLOCKED (final)
 * and names nobody. The client had written the invited members locally first,
 * so a refusal that nothing handled left the admin looking at invitations that
 * exist nowhere else.
 *
 * A group's creation is no longer refused for it: the group is born
 * with its creator alone, and the members chosen with it are its FIRST
 * ADMISSION. That admission refused, the group stays, its invitations are taken
 * back, and the creator is told that the people they chose were not invited and
 * where to add people (GRP-019) — not "nobody was added" to a group they think
 * they filled (GRP-020, a later admission's).
 *
 * These run the REAL use cases and the REAL handler against the real schema:
 * the refused admission is taken back by rollbackRefusedAdmission, each outcome
 * is told in words that name nobody — and a transient failure still retries.
 *
 * RULE FOR THIS FILE: every assertion traces to the refusal rules above or to the
 * invariant the source states: the local DB projects only what the server
 * accepted.
 */
const mockAlert = jest.fn();
const mockTellNotSent = jest.fn();
const mockReconcile = jest.fn(async () => undefined);
let mockInfra: unknown;

jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => mockInfra }));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: (...args: unknown[]) => mockReconcile(...(args as [])),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "user-me" }) },
}));
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({
  tellCreateInvitationsNotSent: (...args: unknown[]) => mockTellNotSent(...args),
}));

import { handleFailedParticipantOp } from "@/presentation/hooks/useOutboxFailureHandler";
import { addGroupMembers, createGroup } from "@/core/use-cases/groups";
import { USER_BLOCKED } from "@/core/use-cases/groups/rollbackRefusedAdmission";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { groupAddInviteeBlocked, groupCreateInvitationsNotSent } from "@/shared/errorMessages";
import { CircuitOpenError, RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { makeRow, makeOutbox, makeDeps, type Invoke } from "../helpers/outbox";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(7));
const ME = "user-me";
const FRIEND = "user-friend";
const OTHER = "user-other";

let db: TestDb;
let outbox: OutboxRepository;

beforeEach(() => {
  db = makeTestDb();
  outbox = new OutboxRepository(db, ME);
  mockInfra = { db, outboxRepo: outbox };
  mockAlert.mockClear();
  mockReconcile.mockClear();
  mockTellNotSent.mockClear();
});
afterEach(() => db.close());

const count = (table: string, where = "1=1", ...args: unknown[]) =>
  (
    db.raw
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
      .get(...(args as never[])) as {
      n: number;
    }
  ).n;

const deps = () =>
  ({
    db: {
      runInTransaction: <T>(fn: (tx: never) => Promise<T>) => db.runInTransaction(fn as never),
    },
    conversationRepo: new ConversationRepository(db),
    participantRepo: new ConversationParticipantRepository(db),
    roomRepo: new GroupRoomRepository(db),
    outbox,
    groupStateRepo: new GroupStateRepository(db),
    accountIdentity: identity,
    creatorAccountPublicKey: identity.publicKey,
    groupCrypto: { mintArchiveKeyForGroup: async () => {} },
  }) as never;

const failed = (over: Record<string, unknown>) => ({
  op: "participant.add",
  code: USER_BLOCKED,
  message: "one or more of the selected users cannot be added",
  reason: "some_invitee_blocked",
  conversationId: "conv",
  outboxId: "ob",
  ...over,
});

describe("a new group's first admission the server refused because an invitee can't be added", () => {
  async function createdWith(members: string[]) {
    const { conversationId } = await createGroup(
      { creatorUserId: ME, name: "Trip", memberUserIds: members, isPublic: true },
      deps(),
    );
    const admission = db.raw
      .prepare(`SELECT outbox_id FROM outbox WHERE op = 'participant.add' AND conversation_id = ?`)
      .get(conversationId) as { outbox_id: string };
    return { conversationId, admissionId: admission.outbox_id };
  }

  it("keeps the group, takes the invitations back and tells the creator where to add people", async () => {
    const { conversationId, admissionId } = await createdWith([FRIEND, OTHER]);
    expect(count("conversation_participants", "conversation_id = ?", conversationId)).toBe(3);

    await handleFailedParticipantOp(
      failed({ op: "participant.add", conversationId, outboxId: admissionId }),
    );

    // The group stands — never rolled back for an admission's refusal.
    expect(count("conversations", "conversation_id = ?", conversationId)).toBe(1);
    expect(count("group_state_links", "conversation_id = ?", conversationId)).toBe(1);
    expect(
      count("outbox", "conversation_id = ? AND op = 'conversation.create-group'", conversationId),
    ).toBe(1);
    // The invitations the server never made are gone; the creator stays.
    expect(
      db.raw
        .prepare(`SELECT user_id FROM conversation_participants WHERE conversation_id = ?`)
        .all(conversationId),
    ).toEqual([{ user_id: ME }]);
    // MUTATION: the first admission told apart by nothing (or by a parent the
    // use case no longer sets) — the creator reads "nobody was added".
    expect(mockTellNotSent).toHaveBeenCalledWith(conversationId);
    expect(mockAlert).not.toHaveBeenCalled();
    // The reconcile still runs, as for every refused participant op.
    expect(mockReconcile).toHaveBeenCalledWith(mockInfra, conversationId);
  });

  it("says it in words that name nobody, with its support code", () => {
    expect(groupCreateInvitationsNotSent.code).toBe("GRP-019");
    expect(groupCreateInvitationsNotSent.message).not.toMatch(
      new RegExp(`${FRIEND}|${OTHER}|block`, "i"),
    );
  });

  it("closed with its refused creation, it leaves the group to the creation's own rollback", async () => {
    const { conversationId, admissionId } = await createdWith([FRIEND]);

    await handleFailedParticipantOp(
      failed({
        op: "participant.add",
        code: "PARENT_FAILED",
        conversationId,
        outboxId: admissionId,
      }),
    );

    // MUTATION: the parent outcome reconciled as an admission's — a group the
    // server never made asked for its members.
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockTellNotSent).not.toHaveBeenCalled();
  });
});

describe("a signed admission the server refused because an invitee can't be added", () => {
  const CONV = "grp-1";

  async function groupWithMembers() {
    db.raw
      .exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status, server_seq, crypto_model)
                 VALUES ('${CONV}', 'GROUP', '${ME}', 't', 't', 'ACTIVE', 1, 'archive');
                 INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
                 VALUES ('${CONV}:${ME}', '${CONV}', '${ME}', 'OWNER', 't', 'ACCEPTED', 1);
                 -- A former member the server still holds a row for.
                 INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
                 VALUES ('${CONV}:former', '${CONV}', 'former', 'MEMBER', 't', 'gone', 'ACCEPTED', 5);`);
    return addGroupMembers(
      { conversationId: CONV, adminUserId: ME, userIdsToAdd: [FRIEND, OTHER, "former"] },
      deps(),
    );
  }
  const memberRows = () =>
    db.raw
      .prepare(
        `SELECT user_id, acceptance_status, left_at, server_seq FROM conversation_participants
          WHERE conversation_id = ? ORDER BY user_id`,
      )
      .all(CONV);

  it("takes back the members this device wrote as invited, in one transaction, and tells the user", async () => {
    const { outboxId } = await groupWithMembers();
    expect(memberRows()).toHaveLength(4);

    await handleFailedParticipantOp({
      ...failed({ op: "participant.add", conversationId: CONV, outboxId }),
    });

    // MUTATION: the rollback dropped — invitations that exist nowhere else.
    const rows = memberRows() as { user_id: string }[];
    expect(rows.map(r => r.user_id)).toEqual(["former", ME]);
    // A later admission is not a new group's first: the admin's own words.
    expect(mockTellNotSent).not.toHaveBeenCalled();
    const [title, body] = mockAlert.mock.calls[0] as [string, string];
    expect(title).toBe("Couldn't add to the group");
    expect(body).toBe(
      "Nobody was added: one of the people you chose can't be added to this group. (GRP-020)",
    );
    expect(groupAddInviteeBlocked.code).toBe("GRP-020");
    expect(body).not.toMatch(new RegExp(`${FRIEND}|${OTHER}|block`, "i"));
    expect(db.emitted.map(e => e.topic)).toEqual(
      expect.arrayContaining([`participants_changed:${CONV}`]),
    );
    // The reconcile still runs: it restores what the server holds for a row
    // that was not this device's to delete.
    expect(mockReconcile).toHaveBeenCalledWith(mockInfra, CONV);
  });

  it("leaves a row the server already holds to the reconcile, and a row that is no longer this invitation alone", async () => {
    const { outboxId } = await groupWithMembers();
    // The server acknowledged one of the invitations meanwhile, and the other
    // invitee was accepted.
    db.raw.exec(
      `UPDATE conversation_participants SET server_seq = 9 WHERE conversation_id = '${CONV}' AND user_id = '${FRIEND}';
       UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE conversation_id = '${CONV}' AND user_id = '${OTHER}'`,
    );

    await handleFailedParticipantOp(
      failed({ op: "participant.add", conversationId: CONV, outboxId }),
    );

    // MUTATION: the guards (server_seq IS NULL, PENDING, joined_at) dropped.
    expect((memberRows() as { user_id: string }[]).map(r => r.user_id)).toEqual([
      "former",
      FRIEND,
      ME,
      OTHER,
    ]);
  });

  it("does not delete a member of another admission at another time", async () => {
    const { outboxId } = await groupWithMembers();
    db.raw.exec(
      `UPDATE conversation_participants SET joined_at = 'later' WHERE conversation_id = '${CONV}' AND user_id = '${FRIEND}'`,
    );

    await handleFailedParticipantOp(
      failed({ op: "participant.add", conversationId: CONV, outboxId }),
    );

    expect((memberRows() as { user_id: string }[]).map(r => r.user_id)).toContain(FRIEND);
  });

  it("is this refusal only: another code on the same op, and this code on another op, take nothing back", async () => {
    const { outboxId } = await groupWithMembers();

    await handleFailedParticipantOp(
      failed({ op: "participant.add", code: "CHAIN_UNSIGNABLE", conversationId: CONV, outboxId }),
    );
    await handleFailedParticipantOp(
      failed({ op: "participant.promote", conversationId: CONV, outboxId }),
    );

    // MUTATION: the branch keyed on the op, or on the code, alone.
    expect(memberRows()).toHaveLength(4);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect((mockAlert.mock.calls[0] as string[])[1]).toContain("GRP-010");
  });
});

// A creation no longer answers USER_BLOCKED; its transient failures
// are held in create-parked-keeps-conversation.
describe("a transient failure of an admission still retries as before", () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  async function flushOnce(rows: OutboxRow[], invoke: Invoke) {
    const ob = makeOutbox(rows);
    const { deps: d, emitted } = makeDeps(ob, invoke);
    const flusher = OutboxFlusher.create(d as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    return { ob, emitted };
  }
  beforeAll(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  for (const op of ["participant.add"]) {
    it(`${op}: USER_BLOCKED is final and said once with its reason`, async () => {
      const { ob, emitted } = await flushOnce([makeRow({ op })], async () => {
        throw new RpcError({
          code: USER_BLOCKED as never,
          message: "refused",
          retryable: false,
          details: { reason: "some_invitee_blocked" },
        });
      });

      expect(ob.named("markParked")).toHaveLength(0);
      expect(ob.named("scheduleRetry")).toHaveLength(0);
      const ev = emitted.filter(e => e.topic === "outbox_op_failed");
      expect(ev).toHaveLength(1);
      expect(ev[0].payload).toMatchObject({
        op,
        code: USER_BLOCKED,
        reason: "some_invitee_blocked",
      });
    });

    it(`${op}: a cold-module INVOKE_FAILED (no retryable flag) is retried, never rolled back`, async () => {
      const { ob, emitted } = await flushOnce([makeRow({ op })], async () => {
        throw new RpcError({ code: "INVOKE_FAILED", message: "cold" });
      });

      // MUTATION: USER_BLOCKED (or any code) added to the transient list's
      // opposite — a transient failure marked FAILED rolls the group back.
      expect(ob.named("markFailed")).toHaveLength(0);
      expect(ob.named("scheduleRetry")).toHaveLength(1);
      expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
    });

    it(`${op}: an open circuit defers without spending an attempt`, async () => {
      const { ob, emitted } = await flushOnce([makeRow({ op })], async () => {
        throw new CircuitOpenError("open");
      });

      expect(ob.named("markFailed")).toHaveLength(0);
      expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
    });
  }
});
