/**
 * A Forget's own removal from the roster outlives the wipe.
 *
 * The failure: "Forget this account" queued a `device.revoke` of itself in the
 * outbox and waited a few seconds for the drain, then wiped the database the
 * outbox lives in and ended the session that could send it. Offline or on a slow
 * network the device stayed ACTIVE on the server, and repeated Forgets crept the
 * account up to DEVICE_LIMIT.
 *
 * The end state, held here on the real ledger (in-memory AsyncStorage):
 *   - the Forget signs the removal and ARMS it before the first send, and sends
 *     it once, to `device.revoke-self`, with no session;
 *   - the entry goes only when the server answers: landed, or a refusal that
 *     names itself; a transient failure, or a refusal that does not come from
 *     the function, keeps it;
 *   - the launch/reconnection retry sends every owed entry, and names what it
 *     cannot read;
 *   - nothing of a Forget goes through `device.revoke` any more;
 *   - a sign-out's sweep keeps the ledger, and the account's own wipe does not
 *     know it.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockInvoke = jest.fn();
jest.mock("@/auth/authRpc", () => ({
  ...jest.requireActual("@/auth/authRpc"),
  authRpcInvoke: (...args: unknown[]) => mockInvoke(...args),
}));
const mockLog: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
jest.mock("@/infrastructure/logger/teardownLog", () => ({
  teardownLog: {
    debug: (msg: string, fields?: Record<string, unknown>) =>
      mockLog.push({ level: "debug", msg, fields }),
    info: (msg: string, fields?: Record<string, unknown>) =>
      mockLog.push({ level: "info", msg, fields }),
    warn: (msg: string, fields?: Record<string, unknown>) =>
      mockLog.push({ level: "warn", msg, fields }),
    error: (msg: string, _err?: unknown, fields?: Record<string, unknown>) =>
      mockLog.push({ level: "error", msg, fields }),
  },
}));
// What the Forget step reaches for: the infra, the seed, the install id, the
// wrap key and the signing use case. The use case itself is held by the
// revoke-device spec; here it is the ORDER and the ledger that matter.
const mockFresh = jest.fn();
const mockRecorded = jest.fn();
const mockSign = jest.fn();
jest.mock("@/core/use-cases/deviceIdentity/signSelfRemoval", () => ({
  freshSelfRemovalHead: (...a: unknown[]) => mockFresh(...a),
  recordedSelfRemovalHead: (...a: unknown[]) => mockRecorded(...a),
  signSelfRemoval: (...a: unknown[]) => mockSign(...a),
}));
const mockOutboxEnqueue = jest.fn();
// The own row a Forget reads its offline commitment from, and the server's verified one.
const mockOwnRow: { current: Record<string, unknown> | null } = { current: null };
const mockServerCommitment = jest.fn();
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    db: { getFresh: async () => mockOwnRow.current },
    profileRemovalCommitment: () => mockServerCommitment(),
    devicePrekeySecretRepo: {},
    serverClock: {},
    rpc: {},
    ownRosterRepo: {},
    rosterRevokedIdRepo: {},
    ownDeviceCredentialRepo: {},
    outboxRepo: { enqueue: mockOutboxEnqueue },
  }),
}));
jest.mock("@/data/crypto", () => ({
  SeedStorage: { loadSeed: async () => new Uint8Array(32).fill(7) },
}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  readDeviceInstallId: async () => "android-THIS",
}));
jest.mock("@/data/crypto/v2/accountIdentity", () => ({
  deriveAccountIdentity: () => ({ publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) }),
}));
jest.mock("@/data/crypto/v2/secretStore", () => ({ getWrapKey: async () => new Uint8Array(32) }));

import { AuthRpcError } from "@/auth/authRpc";
import {
  PENDING_SELF_REVOKE_KEY,
  __resetPurgeLedgerChainForTests,
  armPendingSelfRevoke,
  listPendingSelfRevokes,
  settlePendingSelfRevoke,
  type SelfRevokeRequest,
} from "@/shared/purgeLedger";
import { revokeThisDeviceBeforeForget } from "@/features/settings/services/forgetSelfRevoke";
import {
  judgeSelfRevokeSend,
  retryPendingSelfRevokes,
} from "@/features/settings/services/owedSelfRevoke";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";

const ROOT = join(__dirname, "..", "..");
const DEVICE = "android-THIS";
const request = (version = 3, blob = `blob-v${version}`): SelfRevokeRequest => ({
  user_id: "user-1",
  roster_version: version,
  roster_blob: blob,
  account_sig: "sig",
  cosig: "cosig",
});
const HEAD = { kind: "head", from: "served", head: {}, renewal: null };
const SIGNED = { outcome: "signed", rosterVersion: 3, request: request() };

const owedIds = async () => (await listPendingSelfRevokes()).owed.map(o => o.deviceId);
const logged = (msg: string) => mockLog.filter(l => l.msg === msg);
const refusal = (code: string, retryable: boolean, reason?: string) =>
  new AuthRpcError(code, reason ?? code, retryable, reason ? { reason } : {});

beforeEach(async () => {
  __resetPurgeLedgerChainForTests();
  await AsyncStorage.clear();
  mockInvoke.mockReset();
  mockFresh.mockReset();
  mockRecorded.mockReset();
  mockSign.mockReset();
  mockOutboxEnqueue.mockReset();
  mockServerCommitment.mockReset();
  mockOwnRow.current = null;
  mockLog.length = 0;
  mockFresh.mockResolvedValue(HEAD);
  mockSign.mockResolvedValue(SIGNED);
});

describe("Forget: sign, arm, send once [E4]", () => {
  it("arms the signed removal BEFORE it is sent, sends it once with no session, and settles it on the answer", async () => {
    let armedAtSend: string[] = [];
    mockInvoke.mockImplementation(async () => {
      armedAtSend = await owedIds();
      return { outcome: "landed" };
    });

    await revokeThisDeviceBeforeForget("root-1", "user-1");

    // MUTATION: armed after the send — a send that never returns (the app
    // killed mid-teardown) leaves nothing owed.
    expect(armedAtSend).toEqual([DEVICE]);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    const [op, payload, opts] = mockInvoke.mock.calls[0];
    expect(op).toBe("device.revoke-self");
    expect(payload).toEqual(request());
    // MUTATION: sent under the session — after the logout there is none, and at
    // a later launch it would be another account's.
    expect(opts).toMatchObject({ withoutSession: true });
    // MUTATION: the entry kept after `landed` — the next launch sends it again.
    expect(await owedIds()).toEqual([]);
    // MUTATION: the old path left beside the new one (a dual path).
    expect(mockOutboxEnqueue).not.toHaveBeenCalled();
  });

  it("keeps the removal owed when the network does not answer", async () => {
    mockInvoke.mockRejectedValue(new AuthRpcError("TIMEOUT", "timed out", true));

    await revokeThisDeviceBeforeForget("root-1", "user-1");

    // MUTATION: the entry dropped on a transient failure — E4 itself.
    expect(await owedIds()).toEqual([DEVICE]);
    expect(logged("forget.self_revoke_kept")).toHaveLength(1);
  });

  it("signs on the recorded head when the served chain cannot be read (offline)", async () => {
    mockFresh.mockRejectedValue(new Error("network request failed"));
    mockRecorded.mockResolvedValue({ ...HEAD, from: "recorded" });
    mockInvoke.mockRejectedValue(new AuthRpcError("SERVER_ERROR", "network error", true));

    await revokeThisDeviceBeforeForget("root-1", "user-1");

    // MUTATION: nothing signed offline — the device stays ACTIVE.
    expect(mockSign).toHaveBeenCalledTimes(1);
    expect(mockSign.mock.calls[0][1]).toMatchObject({ from: "recorded" });
    expect(logged("forget.self_revoke_signed_on_recorded_head")).toHaveLength(1);
    expect(await owedIds()).toEqual([DEVICE]);
  });

  it("signs nothing on a chain it cannot extend, and never falls to the recorded head for it", async () => {
    mockFresh.mockResolvedValue({ kind: "unextendable", verdict: "refused", rosterVersion: 3 });

    await revokeThisDeviceBeforeForget("root-1", "user-1");

    expect(mockRecorded).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(await owedIds()).toEqual([]);
    expect(logged("forget.self_revoke_failed")).toHaveLength(1);
  });

  it("owes nothing for a device the roster does not list, or one that lapsed", async () => {
    mockFresh.mockResolvedValue({ kind: "not_on_roster" });
    await revokeThisDeviceBeforeForget("root-1", "user-1");
    mockFresh.mockResolvedValue(HEAD);
    mockSign.mockResolvedValue({ outcome: "lapsed" });
    await revokeThisDeviceBeforeForget("root-1", "user-1");

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(await owedIds()).toEqual([]);
  });
});

// The teardown skips its push legs only when the server took the removal
// (its commit purged the device's mailbox row and push rows), so the step says which it was.
describe("Forget: the step answers whether the removal landed", () => {
  it.each(["landed", "already_landed", "already_removed"])(
    "answers landed on the function's %s",
    async outcome => {
      mockInvoke.mockResolvedValue({ outcome });
      // MUTATION: the verdict not returned (or always "not_landed") — the teardown sends the
      // push clear after the revoke, and the gateway refuses it as a removed device's.
      expect(await revokeThisDeviceBeforeForget("root-1", "user-1")).toBe("landed");
    },
  );

  it("answers not_landed when the removal was kept, refused, or never sent", async () => {
    mockInvoke.mockRejectedValue(new AuthRpcError("TIMEOUT", "timed out", true));
    // MUTATION: "landed" for a kept removal — the device stays listed, its mailbox row on this
    // phone's topic, and nothing clears it.
    expect(await revokeThisDeviceBeforeForget("root-1", "user-1")).toBe("not_landed");
    mockInvoke.mockReset();
    mockInvoke.mockRejectedValue(refusal("VALIDATION_FAILED", false, "link_stale"));
    expect(await revokeThisDeviceBeforeForget("root-1", "user-1")).toBe("not_landed");
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue({ outcome: "something_new" });
    expect(await revokeThisDeviceBeforeForget("root-1", "user-1")).toBe("not_landed");
    mockFresh.mockResolvedValue({ kind: "not_on_roster" });
    expect(await revokeThisDeviceBeforeForget("root-1", "user-1")).toBe("not_landed");
  });
});

describe("judging an answer [E4]", () => {
  const judge = (send: () => Promise<{ outcome?: unknown }>) =>
    judgeSelfRevokeSend(request(), send);

  it("settles on every outcome that says the device is off the roster", async () => {
    for (const outcome of ["landed", "already_landed", "already_removed"]) {
      expect(await judge(async () => ({ outcome }))).toEqual({ kind: "landed", outcome });
    }
  });

  it("is final only for the function's own named refusal", async () => {
    expect(await judge(() => Promise.reject(refusal("CONFLICT", false, "link_stale")))).toEqual({
      kind: "refused",
      code: "CONFLICT",
      reason: "link_stale",
    });
    // MUTATION: any non-retryable refusal read as final — a gateway that does
    // not take the call (a deploy without `public: true`) drops every owed
    // removal on this phone, for good.
    expect((await judge(() => Promise.reject(refusal("FORBIDDEN", false)))).kind).toBe("kept");
    // MUTATION: a retryable refusal dropped because it has a name (the budget).
    expect(
      (await judge(() => Promise.reject(refusal("RATE_LIMITED", true, "self_revoke_budget")))).kind,
    ).toBe("kept");
  });

  it("keeps an ok it cannot read as the device being gone", async () => {
    // MUTATION: any ok settles — an answer this build does not know is taken
    // as proof.
    expect((await judge(async () => ({}))).kind).toBe("kept");
    expect((await judge(async () => ({ outcome: "queued" }))).kind).toBe("kept");
  });
});

describe("the retry at launch and reconnection [E4]", () => {
  it("sends every owed removal; settles the answered, keeps the transient", async () => {
    await armPendingSelfRevoke("dev-landed", request(3, "a"), 1);
    await armPendingSelfRevoke("dev-offline", request(4, "b"), 2);
    await armPendingSelfRevoke("dev-stale", request(5, "c"), 3);
    const send = jest.fn(async (r: SelfRevokeRequest) => {
      if (r.roster_blob === "a") return { outcome: "already_landed" };
      if (r.roster_blob === "b") throw new AuthRpcError("TIMEOUT", "timed out", true);
      throw refusal("CONFLICT", false, "link_stale");
    });

    await retryPendingSelfRevokes(send);

    // Oldest first, each once.
    expect(send.mock.calls.map(c => c[0].roster_blob)).toEqual(["a", "b", "c"]);
    expect(await owedIds()).toEqual(["dev-offline"]);
    // `link_stale` is said as what the owner does about it.
    const stale = logged("forget.self_revoke_stale");
    expect(stale).toHaveLength(1);
    expect(String(stale[0].fields?.action)).toMatch(/My devices on another phone/);
  });

  it("names a final refusal by its reason and drops it", async () => {
    await armPendingSelfRevoke(DEVICE, request(), 1);
    await retryPendingSelfRevokes(async () => {
      throw refusal("AUTH_FORBIDDEN", false, "signature_invalid");
    });
    expect(await owedIds()).toEqual([]);
    expect(logged("forget.self_revoke_refused")[0].fields).toMatchObject({
      reason: "signature_invalid",
    });
  });

  it("names an entry it cannot read, drops it, and still sends the others", async () => {
    await armPendingSelfRevoke(DEVICE, request(), 1);
    const raw = JSON.parse((await AsyncStorage.getItem(PENDING_SELF_REVOKE_KEY)) ?? "{}");
    raw["dev-broken"] = { request: { user_id: "user-1" }, armedAt: 0 };
    await AsyncStorage.setItem(PENDING_SELF_REVOKE_KEY, JSON.stringify(raw));
    const send = jest.fn(async () => ({ outcome: "landed" }));

    await retryPendingSelfRevokes(send);

    // MUTATION: an unreadable entry passed over in silence.
    expect(logged("forget.self_revoke_entry_unreadable")[0].fields).toEqual({
      entries: ["dev-broken"],
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await AsyncStorage.getItem(PENDING_SELF_REVOKE_KEY)).toBeNull();
  });

  it("settles only the request that was answered, never a newer one armed for the same id", async () => {
    await armPendingSelfRevoke(DEVICE, request(3, "old"), 1);
    await armPendingSelfRevoke(DEVICE, request(4, "new"), 2);
    await settlePendingSelfRevoke(DEVICE, request(3, "old"));
    expect((await listPendingSelfRevokes()).owed.map(o => o.request.roster_blob)).toEqual(["new"]);
  });
});

describe("where the ledger lives [E4]", () => {
  const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

  it("survives a sign-out's sweep", () => {
    // MUTATION: the key left out of KEPT_PREFIXES — a later plain logout drops
    // every owed removal on the phone.
    expect(keptBySignOut(PENDING_SELF_REVOKE_KEY)).toBe(true);
    expect(read("src/features/settings/services/vanishUserService.ts")).toContain(
      "PENDING_SELF_REVOKE_KEY",
    );
  });

  it("is not part of the account's own wipe, which it must outlive", () => {
    const wipe = read("src/features/settings/services/walletArtifacts.ts");
    expect(wipe).not.toMatch(/SelfRevoke|PENDING_SELF_REVOKE_KEY/);
  });

  it("is sent from the launch, foreground and reconnection retry", () => {
    const hook = read("src/features/settings/hooks/usePendingPurgeRetry.ts");
    expect(hook).toContain("retryPendingSelfRevokes()");
    expect(hook).toContain("NetInfo.addEventListener");
  });

  it("no Forget goes through device.revoke any more (one path)", () => {
    for (const f of [
      "src/features/settings/services/forgetSelfRevoke.ts",
      "src/core/use-cases/deviceIdentity/signSelfRemoval.ts",
    ]) {
      const src = read(f);
      // MUTATION: the outbox op kept for the Forget beside the new send.
      expect(src).not.toMatch(/["']device\.revoke["']|enqueueRosterOp|outboxRepo|\.enqueue\(/);
    }
    expect(read("src/core/use-cases/deviceIdentity/revokeDevice.ts")).not.toContain(
      "forgettingSelf",
    );
  });
});

describe("A Forget whose own row holds no profile commitment asks the server", () => {
  const commitmentOf = async () => {
    mockInvoke.mockResolvedValue({ outcome: "landed" });
    await revokeThisDeviceBeforeForget("root-1", "user-1");
    const deps = mockSign.mock.calls[0][2] as {
      knownProfileCommitment: () => Promise<{ state: string; version?: number }>;
    };
    return deps.knownProfileCommitment();
  };

  it("an empty row (a publish still queued, a sibling's snapshot): the server's, verified", async () => {
    mockOwnRow.current = { profile_epoch: null, profile_version: null, profile_pair_digest: null };
    mockServerCommitment.mockResolvedValue({ state: "verified", epoch: 2, version: 5 });
    // MUTATION: the row alone — "none" is version 0, refused for an account that has published.
    expect(await commitmentOf()).toMatchObject({ state: "verified", version: 5 });
  });

  it("a row with its commitment is used as it is, offline", async () => {
    mockOwnRow.current = {
      profile_epoch: 1,
      profile_version: 3,
      profile_pair_digest: "ab".repeat(32),
    };
    expect(await commitmentOf()).toMatchObject({ state: "verified", version: 3 });
    expect(mockServerCommitment).not.toHaveBeenCalled();
  });

  it("offline with an empty row: 'none', what this device knows, said by name", async () => {
    mockOwnRow.current = null;
    mockServerCommitment.mockRejectedValue(new Error("offline"));
    expect(await commitmentOf()).toEqual({ state: "none" });
    expect(logged("forget.profile_commitment_unread")).toHaveLength(1);
  });
});

describe("The Forget's online commitment is bounded and never older than recorded", () => {
  it("a read that does not answer in time is what this device knows, said by name", async () => {
    const { serverProfileCommitment } = await import(
      "@/features/settings/services/forgetSelfRevoke"
    );
    const out = await serverProfileCommitment(
      () => new Promise<{ state: string }>(() => undefined),
      null,
      { state: "none" },
      5,
    );
    // MUTATION: awaited unbounded — a slow read holds the Forget to the RPC's own timeout.
    expect(out).toEqual({ state: "none" });
    expect(logged("forget.profile_commitment_timed_out")).toHaveLength(1);
  });

  it("a served blob older than the version a sibling's snapshot recorded is refused", async () => {
    const { serverProfileCommitment } = await import(
      "@/features/settings/services/forgetSelfRevoke"
    );
    const out = await serverProfileCommitment<{ state: string; version?: number }>(
      async () => ({ state: "verified", version: 3 }),
      5,
      { state: "none" },
    );
    // MUTATION: no floor — a withheld newer profile, and the removal commits to an older one.
    expect(out).toEqual({ state: "none" });
    expect(logged("forget.profile_commitment_older")).toHaveLength(1);
  });
});
