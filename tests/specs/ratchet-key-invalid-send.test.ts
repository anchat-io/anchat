/**
 * A session that holds a peer ratchet key no turn can be made with refuses that one
 * device by name, and the fan-out goes on.
 *
 * Keys are judged on receipt now (`stageTurn`), so no new session stores one. A row an
 * older build stored still can: an ML-KEM key that fails FIPS 203's modulus check, or a
 * small-order X25519 key. The send's turn then failed with a plain throw inside the
 * per-target loop, and one contact's device aborted the whole fan-out — the copy to this
 * account's own devices included. Held here with the real `encryptDirectMessage`, the
 * real ratchet session and the real crypto core.
 */
/*
 * Suite 1's cases run under a MIXED REGISTRY (a build accepting {1, 2}): after the cut a
 * production build accepts {2} alone and replaces a held suite-1 session instead of sealing on
 * it (`session.suite_not_accepted_replaced`). The key check is the same for a
 * build that still seals on one, and suite 2's case runs on the production registry's suite.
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
import nacl from "tweetnacl";

import { encryptDirectMessage } from "@/core/use-cases/messages/encryptDirectMessage";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import type { RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import { sessionFromHandshake } from "@/data/crypto/v2/ratchetSession";
import { sessionFromAnyHandshake, type AnySessionState } from "@/data/crypto/v2/sessionOps";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { logger } from "@/infrastructure/logger";

const NOW = 1_700_000_000_000;

let seed = 0;
function ratchetKeys(): RatchetKeyPair {
  seed += 1;
  const x25519Secret = new Uint8Array(32).fill(seed);
  const mlkemSeed = new Uint8Array(64).fill(seed);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

/** A session this device started with `peer`, holding `peerKeys` as its ratchet keys. */
function sessionWith(peerKeys: { x25519Public: Uint8Array; mlkemPublic: Uint8Array }) {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  return sessionFromHandshake({
    suite: CURRENT_SUITE.id,
    rootKey,
    ourKeys: ratchetKeys(),
    peerKeys,
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "me-device",
    installSalt: nacl.randomBytes(16),
  });
}

function honestPeer() {
  const k = ratchetKeys();
  return { x25519Public: k.x25519Public, mlkemPublic: k.mlkemPublic };
}

/** A suite-2 session this device started with `peer`, its first turn to be made with `peerRatchetPublic`. */
function sessionS2With(peerRatchetPublic: Uint8Array) {
  const rootKey = nacl.randomBytes(32);
  const hk = initialHeaderKeys(rootKey);
  return sessionFromAnyHandshake({
    suite: 2,
    role: "initiator",
    rootKey,
    ourKeys: freshRatchetKeysS2(),
    peerRatchetPublic,
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "me-device",
    installSalt: nacl.randomBytes(16),
  });
}

async function fanOut(held: Record<string, AnySessionState>) {
  return encryptDirectMessage(
    {
      plaintext: new Uint8Array([1, 2, 3]),
      targets: Object.keys(held).map(deviceId => ({
        userId: deviceId.startsWith("own") ? "me" : "peer",
        deviceId,
        accountPublicKey: new Uint8Array(32),
        roster: {} as never,
      })),
      nowIso: new Date(NOW).toISOString(),
      nowMs: NOW,
    },
    {
      prekeyBundle: (() => {
        throw new Error("every target holds a session: no bundle is fetched");
      }) as never,
      sessions: {
        loadVersioned: async (_u: string, deviceId: string) => ({
          state: held[deviceId],
          version: 1,
          writtenAt: new Date(NOW).toISOString(),
        }),
        // No floor was raised, and the advertisement was compared just now: the held session
        // is sealed on.
        floors: {
          marksOf: async () => ({ floor: 1, pqReplacedAt: null, suitesCheckedAt: NOW }),
        },
      } as never,
      sessionsVia: "fresh",
      domain: "msg",
      selfDeviceId: "me-device",
      selfIdentity: { secret: new Uint8Array(32), public: new Uint8Array(32) },
      selfCredential: async () => {
        throw new Error("no handshake on this send");
      },
      installSalt: new Uint8Array(16),
      freshRatchetKeys: ratchetKeys,
      freshRatchetKeysS2,
      freshEphemeralKeys: () => {
        throw new Error("no handshake on this send");
      },
      freshOuterSealKeys: () => {
        throw new Error("no handshake on this send");
      },
      serverTime: { nowMs: () => NOW },
      servedSignedPrekeyId: async () => {
        throw new Error("no unanswered session on this send");
      },
    },
  );
}

describe("a poisoned peer ratchet key does not stop sends to the account's other devices", () => {
  const registry = cipherSuite as unknown as { __accepted: { bits: number }; __production: number };
  beforeEach(() => {
    registry.__accepted.bits = 0b11;
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    registry.__accepted.bits = registry.__production;
    jest.restoreAllMocks();
  });

  it.each([
    ["an ML-KEM key that fails the modulus check", "mlkem"],
    ["a small-order X25519 key", "x25519"],
  ] as const)("%s: that device refused by name, the others sealed", async (_n, key) => {
    const bad = honestPeer();
    if (key === "mlkem") bad.mlkemPublic = new Uint8Array(1184).fill(0xff);
    else bad.x25519Public = new Uint8Array(32);

    // MUTATION: the `RatchetKeyInvalidError` catch in the per-target loop removed — this
    //   rejects, and neither the peer's other device nor this account's own gets a copy.
    const result = await fanOut({
      "peer-phone": sessionWith(honestPeer()),
      "peer-poisoned": sessionWith(bad),
      "own-tablet": sessionWith(honestPeer()),
    });

    expect([...result.envelopes.keys()].sort()).toEqual(["own-tablet", "peer-phone"]);
    expect(result.sessions.map(s => s.peerDeviceId).sort()).toEqual(["own-tablet", "peer-phone"]);
    expect(result.refused).toEqual([
      { userId: "peer", deviceId: "peer-poisoned", reason: "ratchet-key-invalid", detail: key },
    ]);
    expect(logger.warn).toHaveBeenCalledWith("session.peer_ratchet_key_invalid", {
      peerDeviceId: "peer-poisoned",
      key,
    });
  });

  it("suite 2: a small-order peer ratchet key refuses that device by name too", async () => {
    // `encryptSession` names suite 2's degenerate agreement as suite 1's turn does.
    // MUTATION: `encryptSession` lets `DegenerateAgreementError` through — the fan-out rejects.
    const result = await fanOut({
      "peer-phone": sessionS2With(honestPeer().x25519Public),
      "peer-poisoned": sessionS2With(new Uint8Array(32)),
      "own-tablet": sessionS2With(honestPeer().x25519Public),
    });
    expect([...result.envelopes.keys()].sort()).toEqual(["own-tablet", "peer-phone"]);
    expect(result.refused).toEqual([
      {
        userId: "peer",
        deviceId: "peer-poisoned",
        reason: "ratchet-key-invalid",
        detail: "x25519",
      },
    ]);
  });

  it("a fault of this device is not taken for the peer's key: it still throws", async () => {
    // A rolled-back state is this device's own fault, never one device's verdict.
    // MUTATION: a catch-all in the loop — the rollback is filed as a refused device and a
    //   keystream may be reused on the next send.
    const rolledBack = { ...sessionWith(honestPeer()), sendHighwater: 5 };
    await expect(fanOut({ "peer-phone": rolledBack })).rejects.toThrow(/high-water mark/);
  });
});
