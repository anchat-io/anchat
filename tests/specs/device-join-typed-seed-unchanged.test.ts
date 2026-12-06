/**
 * THE EXISTING WAY IN STAYS AS IT WAS: with care, the existing
 * method must not break.
 *
 * A phone that TYPED the seed joins exactly as before the device link existed:
 * its request is sent only when the owner chooses, carries a key set drawn on
 * the phone itself, and is approved only by the owner's pick of the code the
 * new phone shows, among three — never by the link's approval, which approves
 * only a request whose keys a typed link code covered. Denial, expiry and the
 * recovery that withdraws a request are what they were.
 *
 * Both phones run their real use cases (each its own SQLite) against one server
 * double that holds the request the way `device-join-*` does. The link's code is
 * in the same build, and nothing of it is reached here: no linked keys are held,
 * so the bootstrap draws fresh ones (`linkedDeviceKeys.ts`).
 */
import { advanceJoin, requestJoin } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import {
  approveJoinRequest,
  approveLinkedJoin,
  challengeJoinRequest,
  denyJoinRequest,
  prepareJoinConfirmation,
  reconcileJoinRequests,
  type JoinRequestWire,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { generateDeviceKeys } from "@/data/crypto/v2/deviceIdentity";
import {
  dropLinkedDeviceKeys,
  holdLinkedDeviceKeys,
  linkedDeviceIdFor,
  takeLinkedDeviceKeys,
} from "@/data/crypto/v2/linkedDeviceKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RpcError } from "@/infrastructure/sync/types";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, genesis, headOf, testAccount, testDevice } from "../helpers/rosterChain";
import { heldSessionKey } from "../helpers/sessionKey";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x61);
const USER = alice.userId;
const phone = testDevice(alice, "ios-PHONE", 0xc1);
const typed = testDevice(alice, "android-TYPED", 0xc2);
const NOW = "2026-09-25T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WRAP = new Uint8Array(32).fill(0x3c);

let dDb: TestDb;
let aDb: TestDb;
let admission: OwnDeviceAdmissionRepository;
let joinRequests: AccountJoinRequestRepository;
beforeEach(() => {
  dDb = makeTestDb();
  aDb = makeTestDb();
  admission = new OwnDeviceAdmissionRepository(dDb);
  joinRequests = new AccountJoinRequestRepository(aDb);
});
afterEach(() => {
  dDb.close();
  aDb.close();
});

/** The server's request row, as `device-join-*` hold it. */
function server() {
  let row: (JoinRequestWire & { approved?: boolean }) | null = null;
  const ops: string[] = [];
  const invoke = async (op: string, p: Record<string, unknown>): Promise<unknown> => {
    ops.push(op);
    switch (op) {
      case "device.join-request":
        if (row && row.status === "pending") {
          throw new RpcError({
            code: "CONFLICT",
            message: "pending",
            details: { reason: "join_pending" },
          });
        }
        row = {
          device_id: p.device_id as string,
          credential: p.credential as string,
          request_sig: p.request_sig as string,
          platform: p.platform as string,
          display_name: p.display_name as string,
          commit: p.commit as string,
          nonce_a: null,
          nonce_d: null,
          status: "pending",
          created_at: p.created_at as string,
          expires_at_ms: NOW_MS + 10 * 60 * 1000,
        };
        return { expires_at_ms: row.expires_at_ms };
      case "device.join-list":
        return { requests: row ? [row] : [], answered: [] };
      case "device.join-challenge":
        if (!row || row.status !== "pending") {
          throw new RpcError({
            code: "CONFLICT",
            message: "gone",
            details: { reason: "not_pending" },
          });
        }
        if (row.nonce_a) {
          throw new RpcError({
            code: "CONFLICT",
            message: "taken",
            details: { reason: "join_challenged" },
          });
        }
        row.nonce_a = p.nonce_a as string;
        return {};
      case "device.join-status":
        if (!row) throw new RpcError({ code: "NOT_FOUND", message: "none" });
        return {
          status: row.approved ? "approved" : row.status,
          nonce_a: row.nonce_a,
          expires_at_ms: row.expires_at_ms,
          revealed: row.nonce_d !== null,
        };
      case "device.join-reveal":
        if (row) row.nonce_d = p.nonce_d as string;
        return {};
      default:
        throw new Error(`unexpected op ${op}`);
    }
  };
  return {
    ops,
    invoke,
    get row() {
      return row;
    },
    approve() {
      if (row) row.approved = true;
    },
    end(status: "denied" | "expired" | "withdrawn") {
      if (row) row.status = status as never;
    },
  };
}

function dDeps(s: ReturnType<typeof server>) {
  return {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(dDb.tx() as never) },
    rpc: { invoke: s.invoke } as never,
    admission,
    wrapKey: WRAP,
    sessionKey: heldSessionKey(),
    gateway: { becomeActive: async () => {} },
  };
}

function aDeps(s: ReturnType<typeof server>) {
  return {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(aDb.tx() as never) },
    rpc: { invoke: s.invoke } as never,
    joinRequests,
    outbox: { unsettledOrParkedPayloads: async () => [] } as never,
  };
}

const ask = (s: ReturnType<typeof server>) =>
  requestJoin(
    {
      userId: USER,
      cosigner: cosignerOf(alice, typed),
      displayName: "Pixel 9",
      platform: "android",
      nowIso: NOW,
      deliveryKeys: typed.delivery,
    },
    dDeps(s),
  );

const advance = (s: ReturnType<typeof server>) =>
  advanceJoin({ userId: USER, cosigner: cosignerOf(alice, typed), nowIso: NOW }, dDeps(s));

async function challenge(s: ReturnType<typeof server>) {
  await reconcileJoinRequests({ userId: USER, nowIso: NOW }, aDeps(s));
  await challengeJoinRequest(
    {
      userId: USER,
      deviceId: typed.deviceId,
      cosigner: cosignerOf(alice, phone),
      accountPublicKey: alice.identity.publicKey,
      nowIso: NOW,
    },
    aDeps(s),
  );
}

describe("the typed-seed join", () => {
  it("approves only by the owner's pick of the code the new phone shows, among three", async () => {
    const s = server();
    expect(await ask(s)).toBe("requested");
    expect(await advance(s)).toMatchObject({ kind: "waiting" });
    await challenge(s);
    const shown = await advance(s);
    expect(shown.kind).toBe("code");
    const judged = await prepareJoinConfirmation(
      {
        userId: USER,
        deviceId: typed.deviceId,
        accountPublicKey: alice.identity.publicKey,
        clock: { nowMs: NOW_MS, quantumMs: 60_000 },
      },
      aDeps(s),
    );
    expect(judged.kind).toBe("ready");
    if (judged.kind !== "ready" || shown.kind !== "code") throw new Error("not ready");
    expect(judged.choices).toHaveLength(3);
    expect(judged.choices).toContain(shown.code);
    expect(judged.code).toBe(shown.code);

    const enqueued: string[] = [];
    await approveJoinRequest(
      {
        userId: USER,
        deviceId: typed.deviceId,
        entry: judged.entry,
        head: headOf(alice, [genesis(alice, phone)]),
        cosigner: cosignerOf(alice, phone),
        nowIso: NOW,
        issuedAt: "2026-09-26T00:00:00.000Z",
        rosterExpiresAt: "2026-10-26T00:00:00.000Z",
        groupsToRekey: [],
        profileAtRemoval: { state: "none" as const },
      },
      {
        ...aDeps(s),
        outbox: {
          enqueue: async (_tx: unknown, row: { op: string }) => ({
            outbox_id: `row-${enqueued.push(row.op)}`,
          }),
        } as never,
        accountIdentity: alice.identity,
        ownRoster: { acknowledgeDevice: async () => {}, contestDevice: async () => {} },
        rekeyOwed: { owe: async () => {} },
        archiveKeys: { listHeld: async () => [] },
      },
    );
    expect(enqueued).toEqual(["device.approve"]);
    s.approve();
    expect(await advance(s)).toEqual({ kind: "approved" });
  });

  it("the link's approval never approves a typed-seed request: its keys are no code's", async () => {
    // A link session running on the approving phone for SOME other new phone
    // finds this request and leaves it to the card.
    const s = server();
    await ask(s);
    const someLinkedPhone = generateDeviceKeys();
    const outcome = await approveLinkedJoin(
      {
        userId: USER,
        pin: {
          deviceId: typed.deviceId,
          keysHash: deviceKeysHash({
            suite: typed.credential.suite,
            ed25519Pub: someLinkedPhone.ed25519.publicKey,
            x25519Pub: someLinkedPhone.x25519.publicKey,
            mlkemPub: someLinkedPhone.mlkem.publicKey,
          }),
        },
        cosigner: cosignerOf(alice, phone),
        accountPublicKey: alice.identity.publicKey,
      },
      {
        ...aDeps(s),
        clock: () => ({ nowMs: NOW_MS, quantumMs: 60_000 }),
        nowIso: () => NOW,
        nowMs: () => NOW_MS,
        sleep: async () => {},
        deadlineMs: NOW_MS + 600_000,
        approve: async () => {
          throw new Error("approved a typed-seed request");
        },
      },
    );
    expect(outcome.kind).toBe("mismatch");
    // Nothing was challenged: the card's own answer still comes first.
    expect(s.row?.nonce_a).toBeNull();
    expect(s.ops).not.toContain("device.join-challenge");
  });

  it("a denial is final for the new phone's keys, as before", async () => {
    const s = server();
    await ask(s);
    await reconcileJoinRequests({ userId: USER, nowIso: NOW }, aDeps(s));
    const enqueued: string[] = [];
    await denyJoinRequest(
      { userId: USER, deviceId: typed.deviceId, cosigner: cosignerOf(alice, phone), nowIso: NOW },
      {
        ...aDeps(s),
        outbox: {
          clearRefused: async () => {},
          enqueue: async (_tx: unknown, row: { op: string }) => {
            enqueued.push(row.op);
            return { outbox_id: "ob" };
          },
        } as never,
      },
    );
    expect(enqueued).toEqual(["device.deny"]);
    s.end("denied");
    expect(await advance(s)).toEqual({ kind: "denied" });
    // And stays denied from the row, asking nothing.
    const before = s.ops.length;
    expect(await advance(s)).toEqual({ kind: "denied" });
    expect(s.ops.length).toBe(before);
  });

  it("an expired request is said as expired, and asking again is the owner's", async () => {
    const s = server();
    await ask(s);
    s.end("expired");
    expect(await advance(s)).toEqual({ kind: "expired" });
    expect(await advance(s)).toEqual({ kind: "expired" });
  });

  it("a request a recovery withdrew is 'withdrawn', never 'expired'", async () => {
    const s = server();
    await ask(s);
    s.end("withdrawn");
    expect(await advance(s)).toEqual({ kind: "withdrawn" });
  });

  it("another request already waiting is refused by name, as before", async () => {
    const s = server();
    await ask(s);
    await expect(ask(s)).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("the linked-keys store is empty for every typed path", () => {
  it("names no device id and hands no keys when no link held any", () => {
    expect(linkedDeviceIdFor("root-typed")).toBeNull();
    expect(takeLinkedDeviceKeys("root-typed", "android-ANY")).toBeNull();
  });

  it("hands a link's keys once, to its own account and device id, and zeroes what it drops", () => {
    const keys = generateDeviceKeys();
    holdLinkedDeviceKeys("root-linked", { deviceId: "android-L", keys });
    expect(linkedDeviceIdFor("root-linked")).toBe("android-L");
    expect(takeLinkedDeviceKeys("root-other", "android-L")).toBeNull();
    expect(takeLinkedDeviceKeys("root-linked", "android-X")).toBeNull();
    expect(takeLinkedDeviceKeys("root-linked", "android-L")).toBe(keys);
    expect(takeLinkedDeviceKeys("root-linked", "android-L")).toBeNull();
    const dropped = generateDeviceKeys();
    holdLinkedDeviceKeys("root-drop", { deviceId: "android-D", keys: dropped });
    dropLinkedDeviceKeys("root-drop");
    expect(dropped.ed25519.seed.every(b => b === 0)).toBe(true);
    expect(dropped.mlkem.seed.every(b => b === 0)).toBe(true);
    expect(linkedDeviceIdFor("root-drop")).toBeNull();
  });
});
