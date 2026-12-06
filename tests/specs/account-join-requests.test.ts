/**
 * The local record of join requests and of a recovery, on REAL SQLite with the
 * real migrations (migrations 0081/0082).
 *
 * The join-request row is ONE request instance, keyed by its `created_at`. The
 * same device asking again after an expiry is a NEW request: it starts over —
 * pending, unrevealed, with no challenge and no pin — because a nonce this
 * device sent for the old request is one the server has already seen, and
 * must never answer the new one. For the same instance, only an authoritative
 * source (the server's pending list) may put an answered request back to
 * pending; an event may be a replay arriving after its answer.
 */
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { AccountRecoveryStateRepository } from "@/data/repositories/AccountRecoveryStateRepository";
import { registerDeviceAdmissionApplyHandlers } from "@/infrastructure/sync/applyHandlers/deviceAdmission";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const USER = "11111111-1111-4111-8111-111111111111";
const DEVICE = "android-new";
const FIRST = "2026-09-25T10:00:00.000Z";
const AGAIN = "2026-09-25T11:00:00.000Z";

let db: TestDb;
let repo: AccountJoinRequestRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new AccountJoinRequestRepository(db);
});
afterEach(() => db.close());

const heard = (createdAt: string, over: { revealed?: boolean; device?: string } = {}) => ({
  user_id: USER,
  device_id: over.device ?? DEVICE,
  display_name: "Pixel 9",
  platform: "android",
  expires_at_ms: Date.parse(createdAt) + 10 * 60 * 1000,
  created_at: createdAt,
  revealed: over.revealed,
});

/** This device answered the request: nonce and pin recorded, then the answer. */
async function answered(status: "approved" | "denied" = "approved") {
  await repo.upsertRequested(heard(FIRST), true, db.tx() as never);
  await repo.recordChallenge(
    USER,
    DEVICE,
    { nonceA: "bm9uY2U=", credHash: "aGFzaA==", commit: "Y29tbWl0" },
    FIRST,
    db.tx() as never,
  );
  await repo.markRevealed(USER, DEVICE, FIRST, db.tx() as never);
  await repo.setStatus(USER, DEVICE, status, FIRST, db.tx() as never);
}

describe("upsertRequested", () => {
  it("records a new request as pending, unrevealed, unchallenged", async () => {
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);
    expect(await repo.find(USER, DEVICE)).toMatchObject({
      status: "pending",
      revealed: 0,
      nonce_a: null,
      pinned_cred_hash: null,
      pinned_commit: null,
      created_at: FIRST,
    });
  });

  it("starts over for a new request instance: status, nonce, pins and reveal all reset", async () => {
    // MUTATION: dropping any `created_at != excluded.created_at` branch keeps
    // the old nonce or pin — a nonce the server has seen, answering a request
    // it may have ground to match.
    await answered();
    await repo.upsertRequested(heard(AGAIN), false, db.tx() as never);
    expect(await repo.find(USER, DEVICE)).toMatchObject({
      status: "pending",
      revealed: 0,
      nonce_a: null,
      pinned_cred_hash: null,
      pinned_commit: null,
      created_at: AGAIN,
    });
  });

  it("keeps an answered status when a non-authoritative event replays the same instance", async () => {
    // An event may arrive after its own answer. MUTATION: making the status
    // branch ignore `authoritative` puts the answered request back on screen.
    await answered("approved");
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);
    expect(await repo.find(USER, DEVICE)).toMatchObject({
      status: "approved",
      revealed: 1,
      nonce_a: "bm9uY2U=",
      pinned_cred_hash: "aGFzaA==",
      pinned_commit: "Y29tbWl0",
    });
  });

  it("sets pending when the server's list says the same instance is pending now", async () => {
    // The drift net: the server KNOWS it is pending. What this device knows
    // about the instance — its challenge and its pin — is kept.
    await answered("denied");
    await repo.upsertRequested(heard(FIRST), true, db.tx() as never);
    expect(await repo.find(USER, DEVICE)).toMatchObject({
      status: "pending",
      nonce_a: "bm9uY2U=",
      pinned_cred_hash: "aGFzaA==",
      pinned_commit: "Y29tbWl0",
    });
  });

  it("never un-reveals the same instance", async () => {
    await repo.upsertRequested(heard(FIRST, { revealed: true }), true, db.tx() as never);
    await repo.upsertRequested(heard(FIRST, { revealed: false }), true, db.tx() as never);
    expect((await repo.find(USER, DEVICE))?.revealed).toBe(1);
  });
});

describe("setStatus", () => {
  it("never turns a contested request into an approved one", async () => {
    // The server's "approved" is about the link that listed ANOTHER key under
    // this id; the owner confirmed a different one by code.
    await repo.upsertRequested(heard(FIRST), true, db.tx() as never);
    await repo.setStatus(USER, DEVICE, "contested", FIRST, db.tx() as never);
    await repo.setStatus(USER, DEVICE, "approved", AGAIN, db.tx() as never);
    expect((await repo.find(USER, DEVICE))?.status).toBe("contested");
  });
});

describe("a withdrawn request", () => {
  it("is no request this device may answer, and a replay of its announcement does not revive it", async () => {
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);
    await repo.setStatus(USER, DEVICE, "withdrawn", FIRST, db.tx() as never);

    // MUTATION: the review card listed by anything but 'pending'.
    expect(await repo.listPendingFromOtherDevices(USER, "ios-this", 0)).toEqual([]);
    // The announcement of the same instance arriving late (an event, not the
    // server's list) keeps the answer.
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);
    expect((await repo.find(USER, DEVICE))?.status).toBe("withdrawn");
  });

  it("is not turned into 'expired' by the reconcile, and a new request starts over", async () => {
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);
    await repo.setStatus(USER, DEVICE, "withdrawn", FIRST, db.tx() as never);

    await repo.expireAllExcept(USER, [], AGAIN, db.tx() as never);
    expect((await repo.find(USER, DEVICE))?.status).toBe("withdrawn");

    await repo.upsertRequested(heard(AGAIN), false, db.tx() as never);
    expect((await repo.find(USER, DEVICE))?.status).toBe("pending");
  });

  it("is what the real apply handler writes for device.join_answered {withdrawn}", async () => {
    const handlers = new Map<string, ApplyHandler>();
    registerDeviceAdmissionApplyHandlers(
      {
        registerHandler: (t: string, h: ApplyHandler) => handlers.set(t, h),
      } as unknown as SyncEngine,
      {
        selfUserId: () => USER,
        joinRequests: repo,
        recoveryState: new AccountRecoveryStateRepository(db),
      },
    );
    const emitted: string[] = [];
    const tx = { ...db.tx(), emit: (t: string) => emitted.push(t) };
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);

    await handlers.get("device.join_answered")!(
      { device_id: DEVICE, status: "withdrawn" },
      tx as never,
      {} as never,
    );

    expect((await repo.find(USER, DEVICE))?.status).toBe("withdrawn");
    expect(emitted).toEqual([`join_requests_changed:${USER}`]);
    expect(await repo.listPendingFromOtherDevices(USER, "ios-this", 0)).toEqual([]);
  });

  it("drops only the withdrawn phone's card, not another device's", async () => {
    await repo.upsertRequested(heard(FIRST), false, db.tx() as never);
    await repo.upsertRequested(heard(FIRST, { device: "ios-other" }), false, db.tx() as never);
    await repo.setStatus(USER, DEVICE, "withdrawn", FIRST, db.tx() as never);

    const cards = await repo.listPendingFromOtherDevices(USER, "ios-this", 0);
    expect(cards.map(c => c.device_id)).toEqual(["ios-other"]);
  });
});

describe("expireAllExcept", () => {
  it("expires every pending request the server no longer lists, and nothing else", async () => {
    await repo.upsertRequested(heard(FIRST, { device: "a" }), true, db.tx() as never);
    await repo.upsertRequested(heard(FIRST, { device: "b" }), true, db.tx() as never);
    await repo.upsertRequested(heard(FIRST, { device: "c" }), true, db.tx() as never);
    await repo.setStatus(USER, "c", "approved", FIRST, db.tx() as never);

    await repo.expireAllExcept(USER, ["b"], AGAIN, db.tx() as never);

    expect((await repo.find(USER, "a"))?.status).toBe("expired");
    expect((await repo.find(USER, "b"))?.status).toBe("pending");
    // Answered already: not "pending" any more, so not the reconcile's to touch.
    expect((await repo.find(USER, "c"))?.status).toBe("approved");
  });

  it("expires them all when the server lists none", async () => {
    await repo.upsertRequested(heard(FIRST), true, db.tx() as never);
    await repo.expireAllExcept(USER, [], AGAIN, db.tx() as never);
    expect((await repo.find(USER, DEVICE))?.status).toBe("expired");
  });
});

describe("AccountRecoveryStateRepository.recordFailedUnlocks", () => {
  it("stores an unknown count as NULL, never as zero", async () => {
    // "Someone failed, count unknown" and "nobody failed" are two facts. The
    // column is nullable (0082) for exactly this. MUTATION: a NOT NULL
    // DEFAULT 0 column makes this insert fail.
    const recovery = new AccountRecoveryStateRepository(db);
    await recovery.recordFailedUnlocks(
      USER,
      { failures: null, seq: 4, atIso: FIRST },
      FIRST,
      db.tx() as never,
    );
    expect(await recovery.find(USER)).toMatchObject({
      failed_unlocks: null,
      failed_unlock_at: FIRST,
      failed_unlock_seq: 4,
      failed_unlock_acked_seq: null,
    });
    await recovery.recordFailedUnlocks(
      USER,
      { failures: 0, seq: 5, atIso: AGAIN },
      AGAIN,
      db.tx() as never,
    );
    expect((await recovery.find(USER))?.failed_unlocks).toBe(0);
  });
});
