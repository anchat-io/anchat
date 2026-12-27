/**
 * A phone removed from its account, signing in again with the seed and NO
 * database for the account: reinstalled, or removed
 * while signed out. The gateway answers 403 DEVICE_REVOKED with the statement
 * the revoking device signed; the phone ties it to itself from the seed it is
 * signing in with and the hardware key it holds, nothing else.
 *
 * The REAL live wiring (`judgeRefusalForAccount`) runs over the real SeedStorage
 * and device-key module stubs, with no open infrastructure: the case the first
 * form of the evidence could not read (it named the AnChat device id, which
 * lives in the account's database; the phone erased nothing and told the person
 * to remove the account and add it again).
 */
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha256";
import { RevokedDeviceError, deviceIdOf, deviceProofMessage } from "@orama-network/orama";

const logged: Array<{ level: string; msg: string }> = [];
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: (msg: string) => void logged.push({ level: "warn", msg }),
    error: (msg: string) => void logged.push({ level: "error", msg }),
  },
}));
// No signed-in account, so no open infrastructure: nothing to read a standing or
// an AnChat device id from. A test that opens one sets `mockOpenInfra`.
let mockOpenInfra: Record<string, unknown> | null = null;
jest.mock("@/infrastructure/CompositionRoot", () => ({
  tryGetLocalFirstInfra: () => mockOpenInfra,
}));
// The standing is read from the account's roster and admission rows — open, or
// read closed from the file on disk — and a spec says which it is.
let mockStanding: { kind: string } = { kind: "unknown" };
jest.mock("@/infrastructure/crypto/deviceStanding", () => ({
  thisDeviceStanding: async () => mockStanding,
}));
// The account's database on disk, read without opening it: none by
// default — a phone reinstalled, or one whose data went. A spec that holds one
// sets `mockClosedDb` to the identity it records.
let mockClosedDb: { identity: string | null } | null = null;
const closedReads: string[] = [];
// The seed root each closed read was keyed by: the file's key is the
// root's, so a read that is not handed one cannot open the file.
const closedRoots: string[] = [];
jest.mock("@/infrastructure/db/LocalDb", () => ({
  readClosedAccountDatabase: async (
    accountId: string,
    rootId: string,
    read: (db: { get: (sql: string) => Promise<unknown> }) => Promise<unknown>,
  ) => {
    closedReads.push(accountId);
    closedRoots.push(rootId);
    if (!mockClosedDb) return null;
    const db = mockClosedDb;
    return read({
      get: async (sql: string) =>
        sql.includes("device_prekey_secrets") && db.identity ? { device_id: db.identity } : null,
    });
  },
}));

import { ENV } from "@/config/env";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { deriveAccountIdentity, signWithAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { canonicalDeviceRemoval } from "@/data/crypto/v2/canonical";
import { clearSelfAccountIdentityCache } from "@/data/crypto/v2/selfAccountIdentity";
import { judgeRefusalForAccount } from "@/infrastructure/auth/gatewayRevocationLive";
import {
  claimDeviceKey,
  deviceIdOfSigner,
  deviceSignerFor,
  forgetDeviceKey,
} from "@/infrastructure/auth/deviceSessionKey";
import { encodeRemovalEvidence } from "@/infrastructure/auth/revocationEvidence";
import { genesis, next, testAccount, testDevice, wireOf } from "../helpers/rosterChain";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x44);
const keep = testDevice(alice, "ios-KEEP", 0x61);
const gone = testDevice(alice, "android-GONE", 0x62);
const head = wireOf(
  next(alice, next(alice, genesis(alice, keep), { add: [gone], by: keep }), {
    remove: [gone.deviceId],
    by: keep,
  }),
);

const ROOT = "rootnodb";
const ADDRESS = "SoLAddressOfThePhoneRemovedWhileSignedOut1";
const SEED = new Uint8Array(64).fill(7);
const OTHER_ROOT = "rootother";
const OTHER_SEED = new Uint8Array(64).fill(9);
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** The revoker's device: a key this phone has never met, as the gateway records its proof. */
async function proofOf(revokedDid: string) {
  const sk = p256.utils.randomPrivateKey();
  const pub = p256.getPublicKey(sk, false);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64url(pub.slice(1, 33)),
    y: b64url(pub.slice(33, 65)),
  };
  const message = deviceProofMessage(
    "revoke",
    ENV.NAMESPACE,
    revokedDid,
    1_700_000_000,
    "proof-id-1",
  );
  const sig = p256.sign(sha256(new TextEncoder().encode(message)), sk, {
    prehash: false,
    lowS: false,
  });
  return {
    namespace: ENV.NAMESPACE,
    device_id: await deviceIdOf(jwk),
    public_key: jwk,
    iat: 1_700_000_000,
    id: "proof-id-1",
    sig: b64url(sig.toCompactRawBytes()),
  };
}

/** The gateway's refusal of a sign-in as a revoked device, carrying `evidence`. */
async function refusalFor(did: string, evidence: string | null) {
  return new RevokedDeviceError("this device was revoked", 403, "DEVICE_REVOKED", {
    revocation: {
      device_id: did,
      revoked_at: "2026-10-31T12:00:00.000Z",
      revoked_by: "device",
      proof: await proofOf(did),
      evidence,
    },
  });
}

/** What the account's other device attaches when it ends this install's gateway session. */
function statementFor(did: string, seed: Uint8Array = SEED) {
  return encodeRemovalEvidence(
    {
      namespace: ENV.NAMESPACE,
      userId: alice.userId,
      gatewayDeviceId: did,
      deviceId: gone.deviceId,
      head,
      removal: "in-head",
      signedAt: "2026-10-31T12:00:00.000Z",
    },
    deriveAccountIdentity(seed),
  );
}

/** The open infrastructure of a signed-in account, as far as the judge reads it. */
const openInfraOf = (deviceId: string) => ({
  devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: deviceId }) },
  ownRosterRepo: {},
  ownDeviceAdmissionRepo: {},
  serverClock: { nowMs: () => Date.parse("2026-10-31T12:00:00.000Z") },
});

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  runRngHealthCheck();
});

beforeEach(async () => {
  mockOpenInfra = null;
  mockStanding = { kind: "unknown" };
  mockClosedDb = null;
  closedReads.length = 0;
  closedRoots.length = 0;
  authStore.setState({
    status: "unauthenticated",
    userId: null,
    rootId: null,
    walletAddress: null,
    chainType: null,
  });
  logged.length = 0;
  clearSelfAccountIdentityCache();
  await SeedStorage.saveSeed(ROOT, SEED);
  await SeedStorage.saveSeed(OTHER_ROOT, OTHER_SEED);
});

afterEach(async () => {
  await forgetDeviceKey(ADDRESS);
  await SeedStorage.clearSeed(ROOT);
  await SeedStorage.clearSeed(OTHER_ROOT);
  await SeedStorage.removeDeviceAccount(ROOT);
});

describe("a removed phone with no database for the account", () => {
  it("ties the account's statement to itself from the seed and its hardware key, and erases", async () => {
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    const err = await refusalFor(did, statementFor(did));

    const judgment = await judgeRefusalForAccount(err, {
      address: ADDRESS,
      rootId: ROOT,
      userId: null,
    });

    // MUTATION: the check asks the database for the AnChat device id again —
    // with none open it can tie nothing and erases nothing.
    expect(judgment).toEqual({
      act: "erase",
      basis: "account_statement",
      checked: { userId: false, deviceId: false },
    });
    expect(logged.filter(l => l.level === "error")).toEqual([]);
  });

  it("compares the account's id when the device registry knows it", async () => {
    await SeedStorage.registerDeviceAccount({ rootId: ROOT, userId: alice.userId } as never);
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));

    expect(
      await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), {
        address: ADDRESS,
        rootId: ROOT,
        userId: null,
      }),
    ).toMatchObject({ act: "erase", checked: { userId: true, deviceId: false } });

    // The statement is of another account than the registry says this seed is:
    // signed by the same key, over another user id.
    const body = JSON.parse(statementFor(did)) as Record<string, string | number>;
    const forged: Record<string, string | number> = {
      ...body,
      user_id: "99999999-9999-4999-8999-999999999999",
    };
    forged.sig = toBase64(
      signWithAccountIdentity(
        canonicalDeviceRemoval({
          suite: forged.suite as number,
          namespace: forged.namespace as string,
          userId: forged.user_id as string,
          gatewayDeviceId: forged.did as string,
          deviceId: forged.device_id as string,
          rosterVersion: forged.roster_version as number,
          signedAt: forged.signed_at as string,
        }),
        deriveAccountIdentity(SEED),
      ),
    );
    const strange = await judgeRefusalForAccount(await refusalFor(did, JSON.stringify(forged)), {
      address: ADDRESS,
      rootId: ROOT,
      userId: null,
    });
    expect(strange).toMatchObject({ act: "withhold", gatewayMisbehaving: true });
  });

  it("also compares the AnChat device id when the account's database is open, and refuses another device's", async () => {
    // The account is signed in on this phone: its infrastructure is open, and
    // it has recorded no roster yet.
    authStore.setState({
      status: "authenticated",
      userId: alice.userId,
      rootId: ROOT,
      walletAddress: ADDRESS,
      chainType: "solana",
    });
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    const account = { address: ADDRESS, rootId: ROOT, userId: alice.userId };

    mockOpenInfra = openInfraOf(gone.deviceId);
    expect(await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), account)).toEqual(
      {
        act: "erase",
        basis: "account_statement",
        checked: { userId: true, deviceId: true },
      },
    );

    // The statement pairs this phone's did with another of the account's devices:
    // the revoking device was misled, and this phone, which can tell, refuses it.
    // MUTATION: the open database's device id not offered to the check.
    mockOpenInfra = openInfraOf(keep.deviceId);
    expect(
      await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), account),
    ).toMatchObject({ act: "withhold", kind: "claim_does_not_hold", gatewayMisbehaving: true });
  });

  it("never erases on a statement while its own roster lists it — open or signed out", async () => {
    // Any seed holder signs this statement. The phone's own verified roster
    // says it stands: the roster decides, never the statement.
    await SeedStorage.registerDeviceAccount({ rootId: ROOT, userId: alice.userId } as never);
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    mockStanding = { kind: "member" };

    // Signed out of the account: its database is on disk, read closed.
    mockClosedDb = { identity: gone.deviceId };
    const signedOut = await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), {
      address: ADDRESS,
      rootId: ROOT,
      userId: null,
    });
    // MUTATION: the closed database not read — a signed-out phone's roster
    // is "not compared", and the statement erases it.
    expect(closedReads).toEqual([alice.userId]);
    expect(closedRoots).toEqual([ROOT]);
    expect(signedOut).toMatchObject({ act: "withhold", kind: "contradicts_roster" });
    expect(logged).toContainEqual({
      level: "error",
      msg: "removal.statement_contradicts_own_roster",
    });

    // Signed in: the open database says the same.
    authStore.setState({
      status: "authenticated",
      userId: alice.userId,
      rootId: ROOT,
      walletAddress: ADDRESS,
      chainType: "solana",
    });
    mockOpenInfra = openInfraOf(gone.deviceId);
    expect(
      await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), {
        address: ADDRESS,
        rootId: ROOT,
        userId: alice.userId,
      }),
    ).toMatchObject({ act: "withhold", kind: "contradicts_roster" });
  });

  it("compares the AnChat device its key record says took this did, signed out with no database", async () => {
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    const account = { address: ADDRESS, rootId: ROOT, userId: null };

    // The key record names the device that took the session's key.
    await claimDeviceKey(ADDRESS, gone.deviceId, did);
    expect(await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), account)).toEqual(
      { act: "erase", basis: "account_statement", checked: { userId: false, deviceId: true } },
    );
  });

  it("refuses a statement about another device than its key record names", async () => {
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    await claimDeviceKey(ADDRESS, keep.deviceId, did);
    // MUTATION: the key record not read — "not compared", and a statement
    // pairing this did with another of the account's devices erases it.
    expect(
      await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), {
        address: ADDRESS,
        rootId: ROOT,
        userId: null,
      }),
    ).toMatchObject({ act: "withhold", kind: "claim_does_not_hold", gatewayMisbehaving: true });
  });

  it("does not erase for another account's statement: the seed this phone signs in with is not its", async () => {
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    // Signed by the account whose seed is SEED; this phone is signing in with OTHER_SEED.
    const err = await refusalFor(did, statementFor(did, SEED));

    const judgment = await judgeRefusalForAccount(err, {
      address: ADDRESS,
      rootId: OTHER_ROOT,
      userId: null,
    });

    // MUTATION: the key taken from the statement, or from the wrong root.
    expect(judgment).toMatchObject({
      act: "withhold",
      kind: "claim_does_not_hold",
      gatewayMisbehaving: true,
    });
    expect(logged).toContainEqual({ level: "error", msg: "removal.gateway_revocation_invalid" });
  });

  it("does not erase for a statement about another install's key", async () => {
    const mine = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    // The gateway names this install's did in the refusal and serves a genuine
    // statement made for another phone's.
    const err = await refusalFor(mine, statementFor("did-of-another-phone"));

    expect(
      await judgeRefusalForAccount(err, { address: ADDRESS, rootId: ROOT, userId: null }),
    ).toMatchObject({ act: "withhold", gatewayMisbehaving: true });
  });

  it("does not erase after the phone joined again under a new key: the old statement names the old did", async () => {
    const oldDid = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    const old = statementFor(oldDid);
    // The erase forgets the device key; signing in again makes a new one.
    await forgetDeviceKey(ADDRESS);
    const newDid = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));
    expect(newDid).not.toBe(oldDid);

    // A replay of the old statement, served on the new device's refusal.
    expect(
      await judgeRefusalForAccount(await refusalFor(newDid, old), {
        address: ADDRESS,
        rootId: ROOT,
        userId: null,
      }),
    ).toMatchObject({ act: "withhold", kind: "claim_does_not_hold", gatewayMisbehaving: true });
  });

  it("says a revoke nothing from the account backs is unproven, not the gateway's lie", async () => {
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));

    const judgment = await judgeRefusalForAccount(await refusalFor(did, null), {
      address: ADDRESS,
      rootId: ROOT,
      userId: null,
    });

    expect(judgment).toMatchObject({
      act: "withhold",
      kind: "no_statement",
      gatewayMisbehaving: false,
    });
    expect(logged.filter(l => l.level === "error")).toEqual([]);
  });

  it("cannot check, and says so, when this phone holds no seed for the account", async () => {
    await SeedStorage.clearSeed(ROOT);
    const did = await deviceIdOfSigner(await deviceSignerFor(ADDRESS));

    expect(
      await judgeRefusalForAccount(await refusalFor(did, statementFor(did)), {
        address: ADDRESS,
        rootId: ROOT,
        userId: null,
      }),
    ).toMatchObject({ act: "withhold", kind: "cannot_check", gatewayMisbehaving: false });
  });

  it("cannot check when this install holds no device key at all", async () => {
    // No key under this address: nothing to say which device this is.
    expect(
      await judgeRefusalForAccount(await refusalFor("did-x", statementFor("did-x")), {
        address: ADDRESS,
        rootId: ROOT,
        userId: null,
      }),
    ).toMatchObject({ act: "withhold", kind: "cannot_check" });
  });
});
