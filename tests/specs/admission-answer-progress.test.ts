/**
 * A deny of a new phone and a cancel of a recovery are said done only once the
 * server took them.
 *
 * Both are outbox writes the server can refuse for good. The approving phone
 * said "Denied" and "Recovery cancelled — the other phone will not be added"
 * the moment the row was queued, and nothing took that back: a phone that had
 * been removed, had lapsed, or whose cancel arrived after the recovery
 * completed told its owner the other phone was stopped while it was being let
 * in. What is said now comes from the ROW: on its way, landed, refused.
 *
 * REAL: the use cases, OutboxRepository and AccountJoinRequestRepository over
 * SQLite, the pure view decisions the two cards render from, and
 * handleOutboxOpFailed (the platform Alert recorded, the infra this file's).
 *
 * RULE FOR THIS FILE: every case traces to B1.
 */
const mockAlert = jest.fn();
const mockInfra: { current: Record<string, unknown> | null } = { current: null };
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra.current,
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "11111111-1111-4111-8111-111111111111" }) },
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

import {
  ADMISSION_ANSWER_OPS,
  DEVICE_DENY_OP,
  RECOVERY_CANCEL_OP,
  answerProgressOf,
  denyKey,
  denyViewOf,
  recoveryAlertViewOf,
  recoveryCancelKey,
} from "@/core/use-cases/deviceAdmission/answerProgress";
import {
  approveJoinRequest,
  DEVICE_APPROVE_OP,
  denyJoinRequest,
  joinRequestsTopic,
  refusedApproveRestoresTo,
  restoreRefusedApprove,
  restoreRefusedDeny,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { rosterEntryFor } from "@/data/crypto/v2/roster";
import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { accountRecoveryTopic } from "@/infrastructure/sync/applyHandlers/deviceAdmission";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, genesis, headOf, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x41);
const phone = testDevice(alice, "ios-PHONE", 0x81);
const newPhone = testDevice(alice, "android-NEW", 0x91);
const USER = alice.userId;
const NOW = "2026-11-03T10:00:00.000Z";

let db: TestDb;
let outbox: OutboxRepository;
let joinRequests: AccountJoinRequestRepository;
const txDb = () => ({
  runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never),
});

beforeEach(async () => {
  db = makeTestDb();
  outbox = new OutboxRepository(db, USER);
  joinRequests = new AccountJoinRequestRepository(db);
  await joinRequests.upsertRequested(
    {
      user_id: USER,
      device_id: newPhone.deviceId,
      display_name: "Pixel",
      platform: "android",
      expires_at_ms: Date.parse(NOW) + 600_000,
      created_at: NOW,
    },
    true,
    db.tx() as never,
  );
  mockAlert.mockClear();
});
afterEach(() => db.close());

const deny = () =>
  denyJoinRequest(
    { userId: USER, deviceId: newPhone.deviceId, cosigner: cosignerOf(alice, phone), nowIso: NOW },
    { db: txDb(), outbox, joinRequests },
  );
const status = async () => (await joinRequests.find(USER, newPhone.deviceId))?.status;
const denyRow = () => outbox.findByOpAndKey(DEVICE_DENY_OP, denyKey(USER, newPhone.deviceId));

describe("a row's progress is what the screens say", () => {
  it("queued, on its way and parked are 'sending'; SYNCED is 'landed'; refused is 'refused'", () => {
    const row = (status: string, terminal = 0) => ({ outbox_id: "o", status, terminal }) as never;
    expect(answerProgressOf(null)).toEqual({ kind: "none" });
    for (const s of ["PENDING", "INFLIGHT"]) {
      expect(answerProgressOf(row(s))).toEqual({ kind: "sending", outboxId: "o" });
    }
    // A parked row is sent again at boot: the server has not answered it.
    expect(answerProgressOf(row("FAILED", 0))).toEqual({ kind: "sending", outboxId: "o" });
    expect(answerProgressOf(row("FAILED", 1))).toEqual({ kind: "refused", outboxId: "o" });
    expect(answerProgressOf(row("SYNCED"))).toEqual({ kind: "landed", outboxId: "o" });
  });

  it("the card says 'Denied' only for a landed deny; a refusal only for the row its tap queued", () => {
    // MUTATION: "denied" for a queued deny — the bug.
    expect(denyViewOf({ kind: "sending", outboxId: "o" }, "o")).toBe("denying");
    expect(denyViewOf({ kind: "landed", outboxId: "o" }, null)).toBe("denied");
    // Queued here and not read back yet: on its way, never nothing.
    expect(denyViewOf({ kind: "none" }, "o")).toBe("denying");
    expect(denyViewOf({ kind: "refused", outboxId: "o" }, "o")).toBe("refused");
    // An older refusal of the same request is not this tap's news.
    expect(denyViewOf({ kind: "refused", outboxId: "old" }, "o")).toBe("denying");
    expect(denyViewOf({ kind: "refused", outboxId: "old" }, null)).toBeNull();
  });

  it("the recovery alert says 'cancelled' only for a landed cancel, and warns again after a refusal", () => {
    const view = (cancel: Parameters<typeof recoveryAlertViewOf>[0]["cancel"], pending = true) =>
      recoveryAlertViewOf({ pending, cancel, cancelledHidden: false, warningHidden: false });
    // MUTATION: "cancelled" at the tap (the session's cancelledFor) — the bug.
    expect(view({ kind: "sending", outboxId: "o" })).toBe("cancelling");
    expect(view({ kind: "landed", outboxId: "o" })).toBe("cancelled");
    expect(view({ kind: "refused", outboxId: "o" })).toBe("warning");
    expect(view({ kind: "none" })).toBe("warning");
    // The server announced it: nothing left to say.
    expect(view({ kind: "landed", outboxId: "o" }, false)).toBeNull();
    // A queued cancel is never hidden by "It was me".
    expect(
      recoveryAlertViewOf({
        pending: true,
        cancel: { kind: "sending", outboxId: "o" },
        cancelledHidden: false,
        warningHidden: true,
      }),
    ).toBe("cancelling");
  });

  it("the cancel's key names the recovery as the alert knows it", () => {
    expect(recoveryCancelKey(USER, "ios-NEW", 1234)).toBe(`${USER}:recovery-cancel:ios-NEW:1234`);
    expect(recoveryCancelKey(USER, "ios-NEW", 1234)).not.toBe(
      recoveryCancelKey(USER, "ios-NEW", 1235),
    );
    expect([...ADMISSION_ANSWER_OPS].sort()).toEqual([DEVICE_DENY_OP, RECOVERY_CANCEL_OP].sort());
  });
});

describe("a deny is queued, not done", () => {
  it("takes the request off the list as 'denying', never 'denied', and queues one row", async () => {
    const { outboxId } = await deny();
    // MUTATION: setStatus "denied" at enqueue.
    expect(await status()).toBe("denying");
    expect(await joinRequests.listPendingFromOtherDevices(USER, phone.deviceId, 0)).toEqual([]);
    expect((await denyRow())?.outbox_id).toBe(outboxId);
    expect(answerProgressOf(await denyRow()).kind).toBe("sending");
  });

  it("the server's list saying pending does not undo a deny on its way", async () => {
    await deny();
    await joinRequests.upsertRequested(
      {
        user_id: USER,
        device_id: newPhone.deviceId,
        display_name: "Pixel",
        platform: "android",
        expires_at_ms: Date.parse(NOW) + 600_000,
        created_at: NOW,
      },
      true,
      db.tx() as never,
    );
    // MUTATION: the `status != 'denying'` guard removed — the card the owner
    // answered comes back while the deny is still in the outbox.
    expect(await status()).toBe("denying");
  });

  it("denying again after a refusal clears the refused row and queues a new one", async () => {
    const first = await deny();
    await outbox.markFailed(first.outboxId, "SEND_REFUSED: approver_not_active");
    const second = await deny();
    expect(second.outboxId).not.toBe(first.outboxId);
    expect((await denyRow())?.outbox_id).toBe(second.outboxId);
  });
});

describe("a deny refused for good puts the request back and says why", () => {
  it("about this phone: the request is waiting again", async () => {
    const { outboxId } = await deny();
    for (const reason of ["approver_not_active", "signer_expired", "signature_invalid"]) {
      await db.execute(`UPDATE account_join_requests SET status = 'denying'`);
      // MUTATION: restoredTo always 'expired' — the request the phone did not
      // deny is off the list, and nobody is asked to answer it again.
      expect(
        await restoreRefusedDeny(
          { outboxId, reason, nowIso: NOW },
          { db: txDb(), outbox, joinRequests },
        ),
      ).toEqual({ deviceId: newPhone.deviceId, restoredTo: "pending" });
      expect(await status()).toBe("pending");
    }
  });

  it("no pending request on the server: not waiting here either; an answer heard meanwhile is kept", async () => {
    const { outboxId } = await deny();
    await restoreRefusedDeny(
      { outboxId, reason: "join_not_pending", nowIso: NOW },
      { db: txDb(), outbox, joinRequests },
    );
    expect(await status()).toBe("expired");
    // Another device approved it, and the server said so first.
    await joinRequests.setStatus(USER, newPhone.deviceId, "approved", NOW, db.tx() as never);
    await restoreRefusedDeny(
      { outboxId, reason: "approver_not_active", nowIso: NOW },
      { db: txDb(), outbox, joinRequests },
    );
    expect(await status()).toBe("approved");
  });

  it("the failure handler restores it and names the reason; parked is not refused", async () => {
    const { outboxId } = await deny();
    const emitted: string[] = [];
    mockInfra.current = {
      db: {
        runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => {
          const tx = db.tx() as unknown as { emit: (t: string) => void };
          const realEmit = tx.emit?.bind(tx);
          tx.emit = (t: string) => {
            emitted.push(t);
            realEmit?.(t);
          };
          return fn(tx as never);
        },
      },
      outboxRepo: outbox,
      accountJoinRequestRepo: joinRequests,
      emitter: { emit: (t: string) => emitted.push(t) },
    };
    // Ran out of attempts: the server never said no. Nothing is undone.
    await handleOutboxOpFailed({
      op: DEVICE_DENY_OP,
      code: "NOT_CONNECTED",
      message: "x",
      reason: null,
      exhausted: true,
      conversationId: null,
      outboxId,
    });
    expect(mockAlert).not.toHaveBeenCalled();
    expect(await status()).toBe("denying");

    // MUTATION: the device.deny branch removed — nothing is said, and the
    // request stays off the list while the new phone still waits.
    await handleOutboxOpFailed({
      op: DEVICE_DENY_OP,
      code: "AUTH_FORBIDDEN",
      message: "approver_not_active",
      reason: "approver_not_active",
      conversationId: null,
      outboxId,
    });
    expect(await status()).toBe("pending");
    expect(emitted).toContain(joinRequestsTopic(USER));
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toBe("Not denied");
    expect(mockAlert.mock.calls[0][1]).toMatch(/no longer an active device.*ADM-023/s);
  });
});

// THE SAME RULE FOR AN APPROVE: the approve was held as
// "approved" from the tap, and the next reconcile against the server's list —
// which says pending until the approve lands — put it back to pending, so the
// card the owner had just answered flashed back until `device.join_answered`.
const approve = async (): Promise<string> => {
  await approveJoinRequest(
    {
      userId: USER,
      deviceId: newPhone.deviceId,
      entry: rosterEntryFor(newPhone.credential),
      head: headOf(alice, [genesis(alice, phone)]),
      cosigner: cosignerOf(alice, phone),
      nowIso: NOW,
      issuedAt: "2026-11-04T00:00:00.000Z",
      rosterExpiresAt: "2026-12-04T00:00:00.000Z",
      groupsToRekey: [],
      profileAtRemoval: null,
    },
    {
      db: txDb(),
      outbox,
      accountIdentity: alice.identity,
      ownRoster: { acknowledgeDevice: async () => {}, contestDevice: async () => {} },
      joinRequests,
      rekeyOwed: { owe: async () => {} },
      archiveKeys: { listHeld: async () => [] },
    },
  );
  const rows = await db.getAll<{ outbox_id: string }>(`SELECT outbox_id FROM outbox WHERE op = ?`, [
    DEVICE_APPROVE_OP,
  ]);
  expect(rows).toHaveLength(1);
  return rows[0].outbox_id;
};
const serverListsItPending = () =>
  joinRequests.upsertRequested(
    {
      user_id: USER,
      device_id: newPhone.deviceId,
      display_name: "Pixel",
      platform: "android",
      expires_at_ms: Date.parse(NOW) + 600_000,
      created_at: NOW,
    },
    true,
    db.tx() as never,
  );

describe("an approve is queued, not done", () => {
  it("takes the request off the list as 'approving', never 'approved'", async () => {
    await approve();
    // MUTATION: setStatus "approved" at enqueue.
    expect(await status()).toBe("approving");
    expect(await joinRequests.listPendingFromOtherDevices(USER, phone.deviceId, 0)).toEqual([]);
  });

  it("the server's list saying pending does not bring back the card the owner answered", async () => {
    await approve();
    await serverListsItPending();
    // MUTATION: 'approving' dropped from the upsert's guard — the bug this holds.
    expect(await status()).toBe("approving");
    expect(await joinRequests.listPendingFromOtherDevices(USER, phone.deviceId, 0)).toEqual([]);
    // Nor does the reconcile's expiry of what the server no longer lists.
    await joinRequests.expireAllExcept(USER, [], NOW, db.tx() as never);
    expect(await status()).toBe("approving");
  });

  it("the server's answer turns it into what it is; a contested request stays contested", async () => {
    await approve();
    await joinRequests.setStatus(USER, newPhone.deviceId, "approved", NOW, db.tx() as never);
    expect(await status()).toBe("approved");

    await db.execute(`UPDATE account_join_requests SET status = 'approving'`);
    await joinRequests.setStatus(USER, newPhone.deviceId, "contested", NOW, db.tx() as never);
    await joinRequests.setStatus(USER, newPhone.deviceId, "approved", NOW, db.tx() as never);
    expect(await status()).toBe("contested");
  });
});

describe("an approve refused for good puts the request back", () => {
  it("not pending on the server: expired; about this phone or the account: still waiting", () => {
    for (const reason of ["no_join_request", "join_expired", "join_not_pending"]) {
      expect(refusedApproveRestoresTo(reason)).toBe("expired");
    }
    for (const reason of [
      "device-limit",
      "join_pending",
      "code_incomplete",
      "approver_not_active",
      "cosigner_expired",
      "issued_in_future",
      "signature_invalid",
      null,
    ]) {
      expect(refusedApproveRestoresTo(reason)).toBe("pending");
    }
  });

  it("only a row still approving: a deny's settle never touches it, an answer heard meanwhile is kept", async () => {
    const outboxId = await approve();
    expect(
      await joinRequests.settleRefusedAnswer(
        USER,
        newPhone.deviceId,
        "denying",
        "pending",
        NOW,
        db.tx() as never,
      ),
    ).toBe(0);
    expect(await status()).toBe("approving");
    await joinRequests.setStatus(USER, newPhone.deviceId, "approved", NOW, db.tx() as never);
    expect(
      await restoreRefusedApprove(
        { outboxId, restoredTo: "pending", nowIso: NOW },
        { db: txDb(), outbox, joinRequests },
      ),
    ).toEqual({ deviceId: newPhone.deviceId, restored: false });
    expect(await status()).toBe("approved");
  });

  it("the failure handler restores it by reason; a lost race and a parked row restore nothing", async () => {
    const outboxId = await approve();
    const emitted: string[] = [];
    mockInfra.current = {
      db: {
        runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => {
          const tx = db.tx() as unknown as { emit: (t: string) => void };
          const realEmit = tx.emit?.bind(tx);
          tx.emit = (t: string) => {
            emitted.push(t);
            realEmit?.(t);
          };
          return fn(tx as never);
        },
      },
      outboxRepo: outbox,
      accountJoinRequestRepo: joinRequests,
      emitter: { emit: (t: string) => emitted.push(t) },
    };
    const failed = (over: { code: string; reason: string | null; exhausted?: boolean }) =>
      handleOutboxOpFailed({
        op: DEVICE_APPROVE_OP,
        message: "x",
        conversationId: null,
        outboxId,
        ...over,
      });

    // Ran out of attempts: the server never said no, and may hold it.
    await failed({ code: "NOT_CONNECTED", reason: null, exhausted: true });
    expect(await status()).toBe("approving");
    // Another link took the version: rebuilt on the new head, still on its way.
    // MUTATION: the lost-race exclusion removed — the card comes back while the
    // rebuilt approve is in the outbox.
    await failed({ code: "CONFLICT", reason: "roster_version_taken" });
    expect(await status()).toBe("approving");

    // The account is full: the owner frees a slot and approves again.
    // MUTATION: the device.approve restore removed — the request stays off the
    // list for good while the new phone still waits.
    await failed({ code: "DEVICE_LIMIT", reason: "device-limit" });
    expect(await status()).toBe("pending");
    expect(emitted).toContain(joinRequestsTopic(USER));

    // The server held no pending request: answered first, or gone.
    await db.execute(`UPDATE account_join_requests SET status = 'approving'`);
    await failed({ code: "CONFLICT", reason: "join_not_pending" });
    expect(await status()).toBe("expired");
  });
});

describe("a recovery cancel refused for good is said by its reason", () => {
  it("recovery_completed: the other phone is in, and the way out is My devices", async () => {
    const emitted: string[] = [];
    mockInfra.current = { emitter: { emit: (t: string) => emitted.push(t) } };
    // MUTATION: the recovery.cancel branch removed — the alert said
    // "cancelled" and nothing ever said otherwise.
    await handleOutboxOpFailed({
      op: RECOVERY_CANCEL_OP,
      code: "CONFLICT",
      message: "recovery_completed",
      reason: "recovery_completed",
      conversationId: null,
      outboxId: "o-cancel",
    });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toBe("Recovery not cancelled");
    expect(mockAlert.mock.calls[0][1]).toMatch(
      /already added to your account.*remove it in My devices.*ADM-033/s,
    );
    // The alert reads its row again, and shows the warning (the row is refused).
    expect(emitted).toEqual([accountRecoveryTopic(USER)]);
  });

  it("every named reason has its own sentence and code", async () => {
    mockInfra.current = { emitter: { emit: () => {} } };
    const reasons = [
      "recovery_completed",
      "recovery_replaced",
      "canceller_not_active",
      "signer_expired",
      "canceller_joined_after_recovery",
      "signature_invalid",
      "no_recovery",
      null,
    ];
    for (const reason of reasons) {
      await handleOutboxOpFailed({
        op: RECOVERY_CANCEL_OP,
        code: "AUTH_FORBIDDEN",
        message: String(reason),
        reason,
        conversationId: null,
        outboxId: "o",
      });
    }
    const said = mockAlert.mock.calls.map(c => c[1] as string);
    expect(new Set(said).size).toBe(reasons.length);
    expect(new Set(said.map(t => t.match(/ADM-\d+/)?.[0])).size).toBe(reasons.length);
  });
});
