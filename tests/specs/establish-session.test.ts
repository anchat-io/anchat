/**
 * Establishing a PQXDH session from a served bundle.
 *
 * The gateway serves the bundle, so the gateway is the attacker in every test
 * below: it substitutes the credential, keeps serving a device the account
 * revoked, forges the prekey signature, or simply leaves a field out. The use
 * case must refuse each by name, and must never open a session "anyway".
 *
 * The one success case then proves the point of the whole exercise — the
 * responder, holding its own private halves, reaches the same root.
 *
 * The build accepts {2} after the cut; the cases that select suite 1 run a MIXED
 * REGISTRY (`buildAccepts`, `ACCEPTED_SESSION_SUITE_BITS` read through a getter, put back
 * to the production set before each case).
 */
jest.mock("@/data/crypto/v2/cipherSuite", () => {
  const actual = jest.requireActual("@/data/crypto/v2/cipherSuite");
  const accepted = { bits: actual.ACCEPTED_SESSION_SUITE_BITS as number };
  return {
    ...actual,
    __esModule: true,
    __accepted: accepted,
    __production: actual.ACCEPTED_SESSION_SUITE_BITS,
    get ACCEPTED_SESSION_SUITE_BITS() {
      return accepted.bits;
    },
    get ACCEPTED_SESSION_SUITES() {
      return actual.sessionSuitesOf(accepted.bits);
    },
  };
});

import * as cipherSuite from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import nacl from "tweetnacl";

import {
  establishSession,
  rpcPrekeyBundle,
  servedSignedPrekeyId,
  verifiedAdvertisement,
} from "@/core/use-cases/session/establishSession";
import { RpcError } from "@/infrastructure/sync/types";
import { canonicalDeviceCredential, canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import { respondToHandshake } from "@/data/crypto/v2/pqxdh";
import { parseHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { genesis, next, type TestAccount, type TestDevice } from "../helpers/rosterChain";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const registry = cipherSuite as unknown as {
  __accepted: { bits: number };
  __production: number;
};
/** A mixed registry: this build accepts `bits` for the rest of the case. */
const buildAccepts = (bits: number) => {
  registry.__accepted.bits = bits;
};
beforeEach(() => {
  registry.__accepted.bits = registry.__production;
});

const PEER = "22222222-2222-4222-8222-222222222222";
const DEVICE = "peer-device-1";
const NOW = "2026-09-20T12:00:00.000Z";

const peerAccount = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x01));
const gatewayAccount = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0xee));
const peerDeviceSigning = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x02));

function x25519(seed: number) {
  const secretKey = new Uint8Array(32).fill(seed);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

const peerIdentity = x25519(0x03);
const peerSpk = x25519(0x04);
const peerOpk = x25519(0x05);
const peerSpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x06));
const peerOpkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x07));

const peerDelivery = deliveryKeyFromSecrets(
  CURRENT_SUITE.id,
  new Uint8Array(32).fill(0x0a),
  new Uint8Array(64).fill(0x0b),
);

const selfIdentity = x25519(0x21);
const selfEphemeral = x25519(0x22);
const selfKeys = {
  identitySecret: selfIdentity.secretKey,
  identityPub: selfIdentity.publicKey,
  ephemeralSecret: selfEphemeral.secretKey,
  ephemeralPub: selfEphemeral.publicKey,
};

const credFields = {
  suite: CURRENT_SUITE.id,
  userId: PEER,
  deviceId: DEVICE,
  ed25519Pub: peerDeviceSigning.publicKey,
  x25519Pub: peerIdentity.publicKey,
  mlkemPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(0x08)).publicKey,
  deliveryKeysHash: peerDelivery.hash,
  createdAt: "2026-09-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
};

const spkFields = {
  suite: CURRENT_SUITE.id,
  // What every build advertises after the cut: {2}.
  sessionSuites: 0b10,
  deviceId: DEVICE,
  spkId: "spk-1",
  spkSeq: 3,
  x25519SpkPub: peerSpk.publicKey,
  mlkemSpkPub: peerSpkMlkem.publicKey,
  createdAt: "2026-09-19T00:00:00.000Z",
};

/** The honest response of `prekeys.fetch`. */
function response(withOpk = true) {
  return {
    cred_suite: credFields.suite,
    spk_suite: spkFields.suite,
    ed25519_pub: toBase64(credFields.ed25519Pub),
    x25519_pub: toBase64(credFields.x25519Pub),
    delivery_keys_hash: toBase64(peerDelivery.hash),
    delivery_x25519_pub: toBase64(peerDelivery.x25519Pub),
    delivery_mlkem_pub: toBase64(peerDelivery.mlkemPub),
    mlkem_pub: toBase64(credFields.mlkemPub),
    account_sig: toBase64(
      nacl.sign.detached(canonicalDeviceCredential(credFields), peerAccount.secretKey),
    ),
    cred_created_at: credFields.createdAt,
    expires_at: credFields.expiresAt,
    spk_id: spkFields.spkId,
    spk_seq: spkFields.spkSeq,
    session_suites: spkFields.sessionSuites,
    x25519_spk_pub: toBase64(spkFields.x25519SpkPub),
    mlkem_spk_pub: toBase64(spkFields.mlkemSpkPub),
    device_sig: toBase64(
      nacl.sign.detached(canonicalSignedPrekey(spkFields), peerDeviceSigning.secretKey),
    ),
    spk_created_at: spkFields.createdAt,
    opk_exhausted: !withOpk,
    ...(withOpk
      ? {
          opk: {
            opk_id: "opk-1",
            x25519_opk_pub: toBase64(peerOpk.publicKey),
            mlkem_opk_pub: toBase64(peerOpkMlkem.publicKey),
          },
        }
      : {}),
  };
}

const peer: TestAccount = {
  userId: PEER,
  identity: { publicKey: peerAccount.publicKey, secretKey: peerAccount.secretKey },
  recovery: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x0a)),
};
const peerDevice: TestDevice = {
  deviceId: DEVICE,
  credential: credFields,
  secretKey: peerDeviceSigning.secretKey,
  ed25519Seed: new Uint8Array(32).fill(0x02),
  delivery: peerDelivery,
};

/** The peer's chain as this device verified it: the served device is its genesis. */
const roster = () => genesis(peer, peerDevice);

function run(
  served: Record<string, unknown>,
  opts: { roster?: ReturnType<typeof roster>; floor?: number } = {},
) {
  const rpc = { invoke: jest.fn().mockResolvedValue(served) };
  return {
    rpc,
    result: establishSession(
      {
        peerUserId: PEER,
        peerDeviceId: DEVICE,
        domain: "msg",
        peerAccountPublicKey: peerAccount.publicKey,
        peerRoster: opts.roster ?? roster(),
        selfKeys,
        nowMs: Date.parse(NOW),
        floor: opts.floor ?? 1,
      },
      { prekeyBundle: rpcPrekeyBundle(rpc) },
    ),
  };
}

describe("establishSession", () => {
  it("derives a session the peer's device can reach", async () => {
    const { rpc, result } = run(response());
    const established = await result;

    expect(rpc.invoke).toHaveBeenCalledWith("prekeys.fetch", {
      user_id: PEER,
      device_id: DEVICE,
      pool: "msg",
    });
    if (!established.ok) throw new Error(`refused: ${established.reason}`);

    // The responder, with its own private halves, reaches the same root from
    // the header alone.
    const responded = respondToHandshake(
      parseHandshakeOffer(established.headerBytes),
      {
        identitySecret: peerIdentity.secretKey,
        identityPub: peerIdentity.publicKey,
        signedPrekeySecret: peerSpk.secretKey,
        signedPrekeyPub: peerSpk.publicKey,
        signedPrekeyMlkemSecret: peerSpkMlkem.secretKey,
        signedPrekeyMlkemPub: peerSpkMlkem.publicKey,
        oneTimePrekey: {
          x25519Secret: peerOpk.secretKey,
          x25519Pub: peerOpk.publicKey,
          mlkemSecret: peerOpkMlkem.secretKey,
          mlkemPub: peerOpkMlkem.publicKey,
        },
      },
      "msg",
      { accepted: ACCEPTED_SESSION_SUITE_BITS, floor: 1, responderSuites: spkFields.sessionSuites },
    );

    expect(toHex(responded.rootKey)).toBe(toHex(established.rootKey));
    expect(toHex(responded.confirmation)).toBe(toHex(established.expectedConfirmation));
    expect(established.oneTimePrekeyExhausted).toBe(false);
  });

  it("reports an exhausted pool rather than hiding it", async () => {
    const established = await run(response(false)).result;
    if (!established.ok) throw new Error(`refused: ${established.reason}`);
    expect(established.oneTimePrekeyExhausted).toBe(true);
    expect(established.offer.opkId).toBeUndefined();
  });

  it("refuses a credential the gateway signed itself", async () => {
    const served = {
      ...response(),
      account_sig: toBase64(
        nacl.sign.detached(canonicalDeviceCredential(credFields), gatewayAccount.secretKey),
      ),
    };
    await expect(run(served).result).resolves.toMatchObject({
      ok: false,
      reason: "bad-credential-signature",
    });
  });

  it("refuses a device the roster revoked", async () => {
    const revoked = next(peer, roster(), { remove: [DEVICE], by: peerDevice });
    await expect(run(response(), { roster: revoked }).result).resolves.toMatchObject({
      ok: false,
      reason: "device-revoked",
    });
  });

  it("refuses a forged signed prekey", async () => {
    const forged = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x77));
    const served = {
      ...response(),
      device_sig: toBase64(nacl.sign.detached(canonicalSignedPrekey(spkFields), forged.secretKey)),
    };
    await expect(run(served).result).resolves.toMatchObject({
      ok: false,
      reason: "bad-prekey-signature",
    });
  });

  it("refuses a response missing the timestamp both signatures cover", async () => {
    const served = { ...response() } as Record<string, unknown>;
    delete served.cred_created_at;
    const result = await run(served).result;
    expect(result).toMatchObject({ ok: false, reason: "unreadable" });
    if (result.ok) throw new Error("expected refusal");
    expect(result.detail).toMatch(/cred_created_at/);
  });

  it("a fetch refused under the prekey budget is thrown, never a session without a key", async () => {
    for (const reason of ["prekey_budget", "prekey_target_budget"]) {
      const refusal = new RpcError({
        code: "RATE_LIMITED",
        message: reason,
        retryable: true,
        details: { reason, retry_after: 60 },
      });
      const rpc = { invoke: jest.fn().mockRejectedValue(refusal) };
      // MUTATION: read as an exhausted pool — the send goes on the signed prekey
      // alone, a downgrade, and nothing says so.
      await expect(
        establishSession(
          {
            peerUserId: PEER,
            peerDeviceId: DEVICE,
            domain: "msg",
            peerAccountPublicKey: peerAccount.publicKey,
            peerRoster: roster(),
            selfKeys,
            nowMs: Date.parse(NOW),
            floor: 1,
          },
          { prekeyBundle: rpcPrekeyBundle(rpc) },
        ),
      ).rejects.toBe(refusal);
    }
  });

  it("names a device that has not published yet, for that device alone", async () => {
    for (const reason of ["no_signed_prekey", "no_credential"]) {
      const rpc = {
        invoke: jest
          .fn()
          .mockRejectedValue(
            new RpcError({ code: "NOT_FOUND", message: reason, details: { reason } }),
          ),
      };
      const result = await establishSession(
        {
          peerUserId: PEER,
          peerDeviceId: DEVICE,
          domain: "msg",
          peerAccountPublicKey: peerAccount.publicKey,
          peerRoster: roster(),
          selfKeys,
          nowMs: Date.parse(NOW),
          floor: 1,
        },
        { prekeyBundle: rpcPrekeyBundle(rpc) },
      );
      // MUTATION: thrown — the whole send fails over one device.
      expect(result).toEqual({ ok: false, reason: "not-published", detail: reason });
    }
    // Any other failure is not that, and still throws.
    const other = {
      invoke: jest.fn().mockRejectedValue(new RpcError({ code: "NOT_FOUND", message: "x" })),
    };
    await expect(
      establishSession(
        {
          peerUserId: PEER,
          peerDeviceId: DEVICE,
          domain: "msg",
          peerAccountPublicKey: peerAccount.publicKey,
          peerRoster: roster(),
          selfKeys,
          nowMs: Date.parse(NOW),
          floor: 1,
        },
        { prekeyBundle: rpcPrekeyBundle(other) },
      ),
    ).rejects.toThrow();
  });

  it("refuses a response with a field left out", async () => {
    const served = { ...response() } as Record<string, unknown>;
    delete served.mlkem_spk_pub;
    await expect(run(served).result).resolves.toMatchObject({
      ok: false,
      reason: "unreadable",
    });
  });
});

describe("the session suite of the handshake", () => {
  /** The honest response, the peer's prekey re-signed advertising `bits`. */
  function advertising(bits: number) {
    const fields = { ...spkFields, sessionSuites: bits };
    return {
      ...response(),
      session_suites: bits,
      device_sig: toBase64(
        nacl.sign.detached(canonicalSignedPrekey(fields), peerDeviceSigning.secretKey),
      ),
    };
  }

  it("runs under the suite it selected, never the prekey's own: suite 2 after the cut", async () => {
    // The peer accepts {1, 2}; this build {2}: the handshake is suite 2, a version-3 header
    // that binds this build's set.
    const established = await run(advertising(0b11)).result;
    if (!established.ok) throw new Error(`refused: ${established.reason}`);
    expect(established.offer.suite).toBe(2);
    expect(established.offer.initiatorSuites).toBe(0b10);
    expect(established.headerBytes[0]).toBe(3);
  });

  it("a mixed registry: suite 1 against a peer that shares only suite 1, a version-2 header with no set", async () => {
    buildAccepts(0b11);
    const established = await run(advertising(0b01)).result;
    if (!established.ok) throw new Error(`refused: ${established.reason}`);
    expect(established.offer.suite).toBe(1);
    expect(established.offer.initiatorSuites).toBeUndefined();
    expect(established.headerBytes[0]).toBe(2);
  });

  it("refuses a served prekey whose highest common suite is below the pair's floor, by name", async () => {
    // A mixed registry: a build of {1, 2}, a peer serving {1}, a pair at floor 2.
    buildAccepts(0b11);
    // MUTATION: `input.floor` not passed to the selection — the pair walks back to suite 1.
    await expect(run(advertising(0b01), { floor: 2 }).result).resolves.toMatchObject({
      ok: false,
      reason: "suite-below-floor",
      detail: "the served prekey's highest common suite 1 is below the floor 2",
    });
  });

  it("the non-spending read answers the whole served bundle, so its advertisement can be verified", async () => {
    const rpc = { invoke: jest.fn().mockResolvedValue(advertising(0b11)) };
    const served = await servedSignedPrekeyId(rpc, PEER, DEVICE);
    expect(rpc.invoke).toHaveBeenCalledWith("prekeys.fetch", {
      user_id: PEER,
      device_id: DEVICE,
      pool: "msg",
      claim_one_time: false,
    });
    if (served.kind !== "advertised") throw new Error(`answered ${served.kind}`);
    expect(
      verifiedAdvertisement(
        served.bundle,
        { accountPublicKey: peerAccount.publicKey, roster: roster() },
        Date.parse(NOW),
      ),
    ).toEqual({ ok: true, spkId: served.spkId, sessionSuites: 0b11 });
  });

  it("refuses a peer device that shares no suite with this build, by name", async () => {
    // A prekey of a build that accepted {1} alone, served after the cut.
    // MUTATION: the selection skipped — a handshake under a suite the peer
    // never advertised.
    await expect(run(advertising(0b01)).result).resolves.toMatchObject({
      ok: false,
      reason: "no-common-suite",
    });
  });

  it("refuses a v4 prekey (no session_suites served) by name, not as a bad signature", async () => {
    const served = { ...response() } as Record<string, unknown>;
    delete served.session_suites;
    await expect(run(served).result).resolves.toMatchObject({
      ok: false,
      reason: "no-session-suites",
    });
    await expect(run({ ...response(), session_suites: 0 }).result).resolves.toMatchObject({
      ok: false,
      reason: "no-session-suites",
    });
  });

  it("refuses a set naming no suite this build knows, by name", async () => {
    await expect(run({ ...response(), session_suites: 0b100 }).result).resolves.toMatchObject({
      ok: false,
      reason: "unsupported-session-suites",
    });
  });

  it("reads a later build's set, {2, 3}, and selects suite 2 from it", async () => {
    // Signed as served: the unknown bit is part of the signed bytes, verified, ignored by
    // the selection. MUTATION: an unknown bit refused — no {2} build reaches a {2, 3} device.
    const later = { ...spkFields, sessionSuites: 0b110 };
    const served = {
      ...response(),
      session_suites: later.sessionSuites,
      device_sig: toBase64(
        nacl.sign.detached(canonicalSignedPrekey(later), peerDeviceSigning.secretKey),
      ),
    };
    const out = await run(served).result;
    expect(out).toMatchObject({ ok: true, offer: { suite: 2 } });
  });

  it("reads a served session_suites that is not an integer as unreadable", async () => {
    await expect(run({ ...response(), session_suites: "1" }).result).resolves.toMatchObject({
      ok: false,
      reason: "unreadable",
    });
  });
});
