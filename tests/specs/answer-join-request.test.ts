/**
 * An existing device's half of a join (steps 2–4).
 *
 * `nonce_a` answers ONE request: the credential and commit this device
 * verified. Sent before they are pinned, it would answer whatever the server
 * serves later — and a server holding the seed, having seen `nonce_a`, could
 * grind a request of its own to the real phone's code. So the order is the
 * design: verify, pin, THEN send; and a nonce is never reused for a different
 * request.
 *
 * Real SQLite for the request rows; real credentials, commits, signatures and
 * roster chains.
 */
import nacl from "tweetnacl";

import {
  approveJoinRequest,
  challengeJoinRequest,
  denyJoinRequest,
  JoinDeviceListedUnderOtherKeyError,
  JoinRequestGoneError,
  JoinRequestRefusedError,
  JoinRequestTakenError,
  type JoinRequestWire,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { DeviceLimitError } from "@/shared/deviceLimit";
import { humanizeAdmissionError } from "@/shared/errorMessages";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { credentialHash, rosterEntryFor } from "@/data/crypto/v2/roster";
import { intentEntry } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { extendChain } from "@/data/crypto/v2/rosterChain";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import {
  joinChallengeBytes,
  joinCommit,
  joinDenyBytes,
  joinRequestBytes,
  signAsDevice,
  verifyDeviceSignature,
} from "@/data/crypto/v2/joinProtocol";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RpcError } from "@/infrastructure/sync/types";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  cosignerOf,
  genesis,
  headOf,
  next,
  testAccount,
  testDevice,
  type TestDevice,
} from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x51);
const USER = alice.userId;
const phone = testDevice(alice, "ios-PHONE", 0xa1);
const tablet = testDevice(alice, "android-TABLET", 0xa2);
const newPhone = testDevice(alice, "android-NEW", 0xa3);
const ASKED = "2026-09-25T10:00:00.000Z";
const NOW = "2026-09-25T10:01:00.000Z";
/** When the approving device signs: server time, after the head's. */
const ISSUED_AT = "2026-09-26T00:00:00.000Z";
const APPROVAL_EXPIRES = "2026-10-26T00:00:00.000Z";
const EXPIRES_MS = Date.parse(ASKED) + 10 * 60 * 1000;

let db: TestDb;
let joinRequests: AccountJoinRequestRepository;
beforeEach(async () => {
  db = makeTestDb();
  joinRequests = new AccountJoinRequestRepository(db);
  await joinRequests.upsertRequested(
    {
      user_id: USER,
      device_id: newPhone.deviceId,
      display_name: "Pixel 9",
      platform: "android",
      expires_at_ms: EXPIRES_MS,
      created_at: ASKED,
    },
    true,
    db.tx() as never,
  );
});
afterEach(() => db.close());

/** A request as `device.join-list` serves it, made the way `requestJoin` makes one. */
function served(
  over: { device?: TestDevice; nonceD?: Uint8Array; signWith?: Uint8Array } = {},
): JoinRequestWire {
  const device = over.device ?? newPhone;
  const credentialBytes = encodeCredential(signDeviceCredential(device.credential, alice.identity));
  const commit = joinCommit(
    USER,
    credentialHash(device.credential),
    over.nonceD ?? new Uint8Array(32).fill(0xd1),
  );
  const sig = signAsDevice(
    joinRequestBytes({
      userId: USER,
      deviceId: device.deviceId,
      credentialBytes,
      commit,
      createdAt: ASKED,
    }),
    over.signWith ?? device.secretKey,
  );
  return {
    device_id: device.deviceId,
    credential: toBase64(credentialBytes),
    request_sig: toBase64(sig),
    platform: "android",
    display_name: "Pixel 9",
    commit: toBase64(commit),
    nonce_a: null,
    nonce_d: null,
    status: "pending",
    created_at: ASKED,
    expires_at_ms: EXPIRES_MS,
  };
}

function harness(list: JoinRequestWire[], onChallenge: () => unknown = () => ({})) {
  const challenges: Array<Record<string, unknown>> = [];
  /** The local row as it stood when the challenge was sent. */
  const rowAtSend: Array<Awaited<ReturnType<AccountJoinRequestRepository["find"]>>> = [];
  const deps = {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "device.join-list") return { requests: list, answered: [] };
        if (op === "device.join-challenge") {
          rowAtSend.push(await joinRequests.find(USER, newPhone.deviceId));
          challenges.push(payload);
          return onChallenge();
        }
        throw new Error(`unexpected op ${op}`);
      },
    } as never,
    joinRequests,
  };
  return { challenges, rowAtSend, deps };
}

const challengeInput = {
  userId: USER,
  deviceId: newPhone.deviceId,
  cosigner: cosignerOf(alice, phone),
  accountPublicKey: alice.identity.publicKey,
  nowIso: NOW,
};

describe("challengeJoinRequest", () => {
  it("verifies and pins BEFORE sending, and sends the nonce it pinned", async () => {
    // MUTATION: moving `recordChallenge` after the invoke leaves no pin at
    // send time — a nonce the server has seen, answering nothing in particular.
    const request = served();
    const h = harness([request]);
    await challengeJoinRequest(challengeInput, h.deps);

    expect(h.challenges).toHaveLength(1);
    expect(h.rowAtSend[0]).toMatchObject({
      pinned_cred_hash: toBase64(credentialHash(newPhone.credential)),
      pinned_commit: request.commit,
    });
    expect(h.rowAtSend[0]?.nonce_a).toBe(h.challenges[0].nonce_a);
    expect(fromBase64(h.challenges[0].nonce_a as string)).toHaveLength(32);
  });

  it("signs the challenge as this device, over the nonce it sends", async () => {
    const h = harness([served()]);
    await challengeJoinRequest(challengeInput, h.deps);
    const c = h.challenges[0];
    expect(c.approver_device_id).toBe(phone.deviceId);
    const bytes = joinChallengeBytes({
      suite: phone.credential.suite,
      userId: USER,
      deviceId: newPhone.deviceId,
      nonceA: fromBase64(c.nonce_a as string),
      createdAt: NOW,
    });
    expect(
      verifyDeviceSignature(fromBase64(c.sig as string), bytes, phone.credential.ed25519Pub),
    ).toBe(true);
  });

  it("re-sends the nonce already pinned for the same request after a restart", async () => {
    // MUTATION: drawing a fresh nonce unconditionally gives two nonces for
    // one request — the server would see both.
    const request = served();
    const h = harness([request]);
    await challengeJoinRequest(challengeInput, h.deps);
    await challengeJoinRequest(challengeInput, h.deps);

    expect(h.challenges).toHaveLength(2);
    expect(h.challenges[1].nonce_a).toBe(h.challenges[0].nonce_a);
  });

  it("draws a fresh nonce and a new pin for a different request under the same device id", async () => {
    // A re-ask carries a new commit. The old nonce is one the server has
    // already seen and must never answer the new request.
    // MUTATION: comparing only `nonce_a !== null` (not the pin) reuses it.
    const first = served();
    const h1 = harness([first]);
    await challengeJoinRequest(challengeInput, h1.deps);

    const reasked = served({ nonceD: new Uint8Array(32).fill(0xd2) });
    expect(reasked.commit).not.toBe(first.commit);
    const h2 = harness([reasked]);
    await challengeJoinRequest(challengeInput, h2.deps);

    expect(h2.challenges[0].nonce_a).not.toBe(h1.challenges[0].nonce_a);
    expect(await joinRequests.find(USER, newPhone.deviceId)).toMatchObject({
      nonce_a: h2.challenges[0].nonce_a,
      pinned_commit: reasked.commit,
    });
  });

  it("names another device answering: CONFLICT join_challenged", async () => {
    const h = harness([served()], () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "join_challenged",
        details: { reason: "join_challenged" },
      });
    });
    await expect(challengeJoinRequest(challengeInput, h.deps)).rejects.toBeInstanceOf(
      JoinRequestTakenError,
    );
  });

  it("names every other CONFLICT as a request that is gone", async () => {
    // Expired, answered, no longer pending: none of them is "another device".
    // MUTATION: mapping every CONFLICT to Taken fails this.
    const h = harness([served()], () => {
      throw new RpcError({
        code: "CONFLICT",
        message: "join_not_pending",
        details: { reason: "join_not_pending" },
      });
    });
    await expect(challengeJoinRequest(challengeInput, h.deps)).rejects.toBeInstanceOf(
      JoinRequestGoneError,
    );
  });

  it("names a request the server no longer lists as pending as gone, and sends nothing", async () => {
    const h = harness([{ ...served(), status: "approved" }]);
    await expect(challengeJoinRequest(challengeInput, h.deps)).rejects.toBeInstanceOf(
      JoinRequestGoneError,
    );
    expect(h.challenges).toEqual([]);
  });

  it("refuses a request its credential's key did not sign — nothing pinned, nothing sent", async () => {
    // MUTATION: sending before `verifyJoinRequest` answers a forgery.
    const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x77));
    const h = harness([served({ signWith: other.secretKey })]);
    const err = await challengeJoinRequest(challengeInput, h.deps).catch(e => e);
    expect(err).toBeInstanceOf(JoinRequestRefusedError);
    expect((err as JoinRequestRefusedError).reason).toBe("request-signature-invalid");
    expect(h.challenges).toEqual([]);
    expect(await joinRequests.find(USER, newPhone.deviceId)).toMatchObject({
      nonce_a: null,
      pinned_cred_hash: null,
      pinned_commit: null,
    });
  });
});

describe("approveJoinRequest", () => {
  const g = genesis(alice, phone);
  const withTablet = next(alice, g, { add: [tablet], by: phone });

  function approveHarness() {
    const enqueued: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const acknowledged: string[] = [];
    const contested: string[] = [];
    return {
      enqueued,
      acknowledged,
      contested,
      deps: {
        db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
        outbox: {
          enqueue: async (_tx: unknown, row: (typeof enqueued)[number]) => {
            enqueued.push(row);
            return { outbox_id: `row-${enqueued.length}` };
          },
        } as never,
        accountIdentity: alice.identity,
        ownRoster: {
          acknowledgeDevice: async (_u: string, id: string) => {
            acknowledged.push(id);
          },
          contestDevice: async (_u: string, id: string) => {
            contested.push(id);
          },
        },
        joinRequests,
        rekeyOwed: { owe: async () => {} },
        archiveKeys: { listHeld: async () => [] },
      },
    };
  }

  it("enqueues device.approve whose link extends the head, carrying the committed credential", async () => {
    const head = headOf(alice, [g, withTablet]);
    const credHash = credentialHash(newPhone.credential);
    const h = approveHarness();
    await approveJoinRequest(
      {
        userId: USER,
        deviceId: newPhone.deviceId,
        entry: rosterEntryFor(newPhone.credential),
        head,
        cosigner: cosignerOf(alice, phone),
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: APPROVAL_EXPIRES,
        groupsToRekey: [],
        profileAtRemoval: { state: "none" as const },
      },
      h.deps,
    );

    expect(h.enqueued.map(e => e.op)).toEqual(["device.approve"]);
    const p = h.enqueued[0].payload;
    const link = parseRosterBlob(
      p.roster_blob as string,
      p.account_sig as string,
      p.cosig as string,
    );
    expect(extendChain(head, link, alice.identity.publicKey).kind).toBe("extended");
    expect(link.authorization).toMatchObject({ kind: "device", deviceId: phone.deviceId });
    expect(link.devices.find(d => d.deviceId === newPhone.deviceId)?.credHash).toEqual(credHash);
    // The intent rides beside the link, so a lost race rebuilds THIS approval.
    expect(p.intent).toEqual({
      kind: "approve",
      deviceId: newPhone.deviceId,
      ...intentEntry(rosterEntryFor(newPhone.credential)),
    });
    // Nothing to acknowledge: the review does not ask about a device whose
    // adding link carries this device's own co-signature.
    expect(h.acknowledged).toEqual([]);
    // Queued is not approved: the server's answer says approved.
    expect((await joinRequests.find(USER, newPhone.deviceId))?.status).toBe("approving");
  });

  it("builds nothing when another device already added the confirmed key, and answers the question", async () => {
    // Tablet's link added the new phone first, under exactly the key the owner
    // confirmed here. A second link listing it would be refused as
    // duplicate-device; the owner's confirmation settles the review's question.
    const byTablet = next(alice, withTablet, { add: [newPhone], by: tablet });
    const h = approveHarness();
    await approveJoinRequest(
      {
        userId: USER,
        deviceId: newPhone.deviceId,
        entry: rosterEntryFor(newPhone.credential),
        head: headOf(alice, [g, withTablet, byTablet]),
        cosigner: cosignerOf(alice, phone),
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: APPROVAL_EXPIRES,
        groupsToRekey: [],
        profileAtRemoval: { state: "none" as const },
      },
      h.deps,
    );

    expect(h.enqueued).toEqual([]);
    expect(h.acknowledged).toEqual([newPhone.deviceId]);
    expect((await joinRequests.find(USER, newPhone.deviceId))?.status).toBe("approved");
  });

  // THE DEVICE LIMIT (at most 5): the approving phone says so BEFORE it
  // signs anything, with the sentence every place shows. The server refuses the
  // same link (DEVICE_LIMIT); this is the owner learning it at the tap.
  describe("the device limit", () => {
    const fleet = Array.from({ length: MAX_DEVICES_PER_ACCOUNT }, (_, i) =>
      testDevice(alice, `fleet-${String(i + 1).padStart(2, "0")}`, 0xc0 + i),
    );
    const input = (head: ReturnType<typeof headOf>) => ({
      userId: USER,
      deviceId: newPhone.deviceId,
      entry: rosterEntryFor(newPhone.credential),
      head,
      cosigner: cosignerOf(alice, fleet[0]),
      nowIso: NOW,
      issuedAt: ISSUED_AT,
      rosterExpiresAt: APPROVAL_EXPIRES,
      groupsToRekey: [],
      profileAtRemoval: { state: "none" as const },
    });
    const LIMIT = MAX_DEVICES_PER_ACCOUNT;
    const gFleet = genesis(alice, fleet[0]);
    const oneShort = next(alice, gFleet, { add: fleet.slice(1, LIMIT - 1), by: fleet[0] });
    const full = next(alice, oneShort, { add: [fleet[LIMIT - 1]], by: fleet[0] });

    it("approves the device that fills the account", async () => {
      const h = approveHarness();
      await approveJoinRequest(input(headOf(alice, [gFleet, oneShort])), h.deps);
      expect(h.enqueued.map(e => e.op)).toEqual(["device.approve"]);
    });

    it("refuses one more before anything is signed, queued or marked approved", async () => {
      const h = approveHarness();
      const attempt = approveJoinRequest(input(headOf(alice, [gFleet, oneShort, full])), h.deps);
      // MUTATION: no check here — a link past the limit is signed and queued, and the
      // owner learns of the refusal from a failed row.
      await expect(attempt).rejects.toBeInstanceOf(DeviceLimitError);
      await expect(attempt).rejects.toMatchObject({ limit: MAX_DEVICES_PER_ACCOUNT });
      expect(h.enqueued).toEqual([]);
      expect((await joinRequests.find(USER, newPhone.deviceId))?.status).toBe("pending");
      // What the owner reads: the account-full sentence, final.
      expect(humanizeAdmissionError(await attempt.catch(e => e), "ADM-020", "x")).toEqual({
        message:
          "This account already has 5 devices. Remove one from My devices on another phone, then try again.",
        code: "ADM-015",
        retryable: false,
      });
    });

    it("approves again once a device is revoked: it frees its slot", async () => {
      const freed = next(alice, full, { remove: [fleet[LIMIT - 1].deviceId], by: fleet[0] });
      const h = approveHarness();
      await approveJoinRequest(input(headOf(alice, [gFleet, oneShort, full, freed])), h.deps);
      expect(h.enqueued.map(e => e.op)).toEqual(["device.approve"]);
    });

    it("is no refusal for a device the head already lists under the confirmed key", async () => {
      // At the limit, with the new phone among the listed: another device added it.
      const withNew = next(alice, oneShort, { add: [newPhone], by: fleet[0] });
      expect(withNew.devices).toHaveLength(LIMIT);
      const h = approveHarness();
      await approveJoinRequest(input(headOf(alice, [gFleet, oneShort, withNew])), h.deps);
      expect(h.enqueued).toEqual([]);
      expect(h.acknowledged).toEqual([newPhone.deviceId]);
    });
  });

  it("refuses when the account lists that id under a key the owner did not confirm", async () => {
    const otherKey = testDevice(alice, newPhone.deviceId, 0xb3);
    const byTablet = next(alice, withTablet, { add: [otherKey], by: tablet });
    const h = approveHarness();
    await expect(
      approveJoinRequest(
        {
          userId: USER,
          deviceId: newPhone.deviceId,
          entry: rosterEntryFor(newPhone.credential),
          head: headOf(alice, [g, withTablet, byTablet]),
          cosigner: cosignerOf(alice, phone),
          nowIso: NOW,
          issuedAt: ISSUED_AT,
          rosterExpiresAt: APPROVAL_EXPIRES,
          groupsToRekey: [],
          profileAtRemoval: { state: "none" as const },
        },
        h.deps,
      ),
    ).rejects.toBeInstanceOf(JoinDeviceListedUnderOtherKeyError);

    expect(h.enqueued).toEqual([]);
    expect(h.acknowledged).toEqual([]);
    // Recorded before refusing: the request is not approved, and the device is
    // a question only its removal answers.
    expect(h.contested).toEqual([newPhone.deviceId]);
    expect((await joinRequests.find(USER, newPhone.deviceId))?.status).toBe("contested");
  });
});

describe("denyJoinRequest", () => {
  it("signs the deny bytes with this device's key, and records the answer", async () => {
    // MUTATION: signing other bytes (or with another key) fails verification.
    const enqueued: Array<{
      op: string;
      idempotency_key: string;
      payload: Record<string, unknown>;
    }> = [];
    await denyJoinRequest(
      {
        userId: USER,
        deviceId: newPhone.deviceId,
        cosigner: cosignerOf(alice, phone),
        nowIso: NOW,
      },
      {
        db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
        outbox: {
          clearRefused: async () => {},
          enqueue: async (_tx: unknown, row: (typeof enqueued)[number]) => {
            enqueued.push(row);
            return { outbox_id: "ob-deny" };
          },
        } as never,
        joinRequests,
      },
    );

    expect(enqueued).toHaveLength(1);
    const row = enqueued[0];
    expect(row.op).toBe("device.deny");
    expect(row.payload.approver_device_id).toBe(phone.deviceId);
    const bytes = joinDenyBytes({
      suite: phone.credential.suite,
      userId: USER,
      deviceId: newPhone.deviceId,
      createdAt: NOW,
    });
    expect(
      verifyDeviceSignature(
        fromBase64(row.payload.sig as string),
        bytes,
        phone.credential.ed25519Pub,
      ),
    ).toBe(true);
    // Queued is not denied: the request is `denying` until the row
    // lands (admission-answer-progress.test.ts).
    expect((await joinRequests.find(USER, newPhone.deviceId))?.status).toBe("denying");
  });
});
