/**
 * The existing phone approves a LINKED device's join request: a new
 * caller of the existing challenge → reveal check → approval, with
 * the link's pin (device id + identity keys the typed code covered) in place of
 * the owner's pick of a code.
 *
 * Only the pinned request is approved, and only inside the window; every other
 * request is left exactly as an ordinary one (no challenge sent, no pin
 * recorded), so its card and its code still work. Real SQLite for the request
 * rows, real credentials, commits and signatures.
 */
import {
  approveLinkedJoin,
  challengeJoinRequest,
  judgeJoinRequest,
  type JoinRequestWire,
  type LinkedJoinPin,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { credentialHash } from "@/data/crypto/v2/roster";
import { deviceKeysHash, type RosterEntry } from "@/data/crypto/v2/canonical";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { joinCommit, joinRequestBytes, signAsDevice } from "@/data/crypto/v2/joinProtocol";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RpcError } from "@/infrastructure/sync/types";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, testAccount, testDevice, type TestDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x51);
const USER = alice.userId;
const phone = testDevice(alice, "ios-PHONE", 0xa1);
const linked = testDevice(alice, "android-LINKED", 0xa3);
/** The same device id under keys the code did not cover. */
const impostor = testDevice(alice, "android-LINKED", 0xb7);
const other = testDevice(alice, "android-OTHER", 0xa4);
const ASKED = "2026-09-25T10:00:00.000Z";
const NOW_MS = Date.parse("2026-09-25T10:01:00.000Z");
const NONCE_D = new Uint8Array(32).fill(0xd1);

const pinOf = (d: TestDevice): LinkedJoinPin => ({
  deviceId: d.deviceId,
  keysHash: deviceKeysHash(d.credential),
});

function served(device: TestDevice, signWith?: Uint8Array): JoinRequestWire {
  const credentialBytes = encodeCredential(signDeviceCredential(device.credential, alice.identity));
  const commit = joinCommit(USER, credentialHash(device.credential), NONCE_D);
  return {
    device_id: device.deviceId,
    credential: toBase64(credentialBytes),
    request_sig: toBase64(
      signAsDevice(
        joinRequestBytes({
          userId: USER,
          deviceId: device.deviceId,
          credentialBytes,
          commit,
          createdAt: ASKED,
        }),
        signWith ?? device.secretKey,
      ),
    ),
    platform: "android",
    display_name: "Pixel 9",
    commit: toBase64(commit),
    nonce_a: null,
    nonce_d: null,
    status: "pending",
    created_at: ASKED,
    expires_at_ms: Date.parse(ASKED) + 10 * 60 * 1000,
  };
}

let db: TestDb;
let joinRequests: AccountJoinRequestRepository;
beforeEach(() => {
  db = makeTestDb();
  joinRequests = new AccountJoinRequestRepository(db);
});
afterEach(() => db.close());

/**
 * The server: lists `list`; a challenge records `nonce_a` and the new phone
 * reveals at once (unless `reveal` is false); `onChallenge` may refuse it.
 */
function harness(
  list: JoinRequestWire[],
  opts: {
    reveal?: boolean;
    onChallenge?: () => unknown;
    windowMs?: number;
    /** The clock moves this far while the challenge is answered. */
    challengeTakesMs?: number;
  } = {},
) {
  let now = NOW_MS;
  const challenges: Array<Record<string, unknown>> = [];
  const approved: Array<{ deviceId: string; entry: RosterEntry }> = [];
  const deps = {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    rpc: {
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "device.join-list") return { requests: list, answered: [] };
        if (op === "device.join-challenge") {
          const refused = opts.onChallenge?.();
          if (refused) throw refused;
          challenges.push(payload);
          now += opts.challengeTakesMs ?? 0;
          const r = list.find(x => x.device_id === payload.device_id)!;
          r.nonce_a = payload.nonce_a as string;
          if (opts.reveal !== false) r.nonce_d = toBase64(NONCE_D);
          return {};
        }
        throw new Error(`unexpected op ${op}`);
      },
    } as never,
    joinRequests,
    outbox: { unsettledOrParkedPayloads: async () => [] } as never,
    clock: () => ({ nowMs: now, quantumMs: 60_000 }),
    nowIso: () => new Date(now).toISOString(),
    nowMs: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    deadlineMs: NOW_MS + (opts.windowMs ?? 10 * 60 * 1000),
    approve: async (deviceId: string, entry: RosterEntry) => {
      approved.push({ deviceId, entry });
    },
    pollMs: 2_000,
  };
  return { deps, challenges, approved };
}

const input = (pin: LinkedJoinPin) => ({
  userId: USER,
  pin,
  cosigner: cosignerOf(alice, phone),
  accountPublicKey: alice.identity.publicKey,
});

describe("approveLinkedJoin", () => {
  it("approves the pinned request through the ordinary challenge and reveal check, showing no code", async () => {
    const h = harness([served(linked)]);
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({ kind: "approved" });
    expect(h.challenges).toHaveLength(1);
    expect(h.approved).toHaveLength(1);
    expect(h.approved[0].deviceId).toBe(linked.deviceId);
    expect(h.approved[0].entry.keysHash).toEqual(deviceKeysHash(linked.credential));
    // The ordinary pin is what the approval stands on.
    const row = await joinRequests.find(USER, linked.deviceId);
    expect(row?.pinned_cred_hash).toBe(toBase64(credentialHash(linked.credential)));
  });

  it("leaves a request for the pinned id under other keys ordinary: no challenge, no pin, no approval", async () => {
    // MUTATION: approve on the device id alone.
    const h = harness([served(impostor)]);
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({
      kind: "mismatch",
      reason: "keys-not-pinned",
    });
    expect(h.challenges).toHaveLength(0);
    expect(h.approved).toHaveLength(0);
    expect(await joinRequests.find(USER, impostor.deviceId)).toBeNull();
  });

  it("the request left ordinary is still answered by the ordinary card, with its code", async () => {
    const list = [served(impostor)];
    const h = harness(list, { reveal: true });
    await approveLinkedJoin(input(pinOf(linked)), h.deps);
    // The review card's path: reconcile, challenge, judge — the code among three.
    await joinRequests.upsertRequested(
      {
        user_id: USER,
        device_id: impostor.deviceId,
        display_name: "Pixel 9",
        platform: "android",
        expires_at_ms: list[0].expires_at_ms,
        created_at: ASKED,
      },
      true,
      db.tx() as never,
    );
    await challengeJoinRequest(
      {
        userId: USER,
        deviceId: impostor.deviceId,
        cosigner: cosignerOf(alice, phone),
        accountPublicKey: alice.identity.publicKey,
        nowIso: ASKED,
      },
      h.deps,
    );
    const local = await joinRequests.find(USER, impostor.deviceId);
    const judged = judgeJoinRequest(list[0], local, USER, alice.identity.publicKey, {
      nowMs: NOW_MS,
      quantumMs: 60_000,
    });
    expect(judged.kind).toBe("ready");
    if (judged.kind === "ready") expect(judged.choices).toContain(judged.code);
  });

  it("leaves a request whose signature its credential's key did not make ordinary", async () => {
    const h = harness([served(linked, other.secretKey)]);
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({
      kind: "mismatch",
      reason: "request-signature-invalid",
    });
    expect(h.challenges).toHaveLength(0);
  });

  it("ignores requests for other devices, and ends interrupted when the pinned one never comes", async () => {
    const h = harness([served(other)]);
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({ kind: "interrupted" });
    expect(h.challenges).toHaveLength(0);
    expect(h.approved).toHaveLength(0);
  });

  it("names another device answering first: taken, nothing approved", async () => {
    const h = harness([served(linked)], {
      onChallenge: () =>
        new RpcError({
          code: "CONFLICT",
          message: "challenged",
          details: { reason: "join_challenged" },
        }),
    });
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({ kind: "taken" });
    expect(h.approved).toHaveLength(0);
  });

  it("approves nothing once the window has passed, even with the reveal in hand", async () => {
    // MUTATION: approve after the 10-minute window.
    const h = harness([served(linked)], { windowMs: 60_000, challengeTakesMs: 61_000 });
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({ kind: "interrupted" });
    expect(h.challenges).toHaveLength(1);
    expect(h.approved).toHaveLength(0);
  });

  it("approves nothing when the new phone never reveals inside the window", async () => {
    const h = harness([served(linked)], { reveal: false, windowMs: 5_000 });
    expect(await approveLinkedJoin(input(pinOf(linked)), h.deps)).toEqual({ kind: "interrupted" });
    expect(h.approved).toHaveLength(0);
  });
});
