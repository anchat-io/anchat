/**
 * A published prekey whose key no handshake can be made with refuses that one
 * device by name, and the fan-out goes on.
 *
 * `verifyPrekeyBundle` checked lengths and signatures only. A signature proves
 * who chose a key, not that it can be used: a group member that signs a prekey
 * whose ML-KEM half is 1184 × 0xFF (FIPS 203's input check fails) or whose
 * X25519 half is of small order (the exchange is all zeros) made
 * `initiateHandshake` THROW, outside any per-target handling — every send that
 * had to start a session with that device aborted for every target, this
 * account's own devices included, and so did the key hand-overs sealed the same
 * way. Now the key material is judged where the bundle is judged: a named
 * verdict, `prekey-key-invalid`, final for that device
 * (`KEY_VERIFICATION_FAILURES`), and the others are sealed to.
 *
 * Held with the real `encryptDirectMessage`, `establishSession`,
 * `verifyPrekeyBundle`, a real signed roster and the real crypto core.
 *
 * MUTATION: removing step 6 (`unusableBundleKey`) from `verifyPrekeyBundle`
 * makes every fan-out row reject (the core's `InvalidInput` or the
 * `DegenerateAgreementError` escapes), and the verdict rows answer `{ ok: true }`.
 */
import nacl from "tweetnacl";

import { encryptDirectMessage } from "@/core/use-cases/messages/encryptDirectMessage";
import { verifyPrekeyBundle, type PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { canonicalDeviceCredential, canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import { x25519PublicKeyUsable } from "@/data/crypto/v2/pqxdh";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { NoDeviceSealedError } from "@/infrastructure/crypto/directTargets";
import {
  SERVER_NOW_MS,
  genesis,
  next,
  testAccount,
  testDevice,
  type TestDevice,
} from "../helpers/rosterChain";

const peer = testAccount("22222222-2222-4222-8222-222222222222", 0x21);
const me = testAccount("33333333-3333-4333-8333-333333333333", 0x61);

/** A small-order X25519 public key: u = 0 (the exchange with it is all zeros). */
const SMALL_ORDER_ZERO = new Uint8Array(32);
/** Another one: u = 1. */
const SMALL_ORDER_ONE = (() => {
  const u = new Uint8Array(32);
  u[0] = 1;
  return u;
})();
/** 1184 × 0xFF: every coefficient 4095 ≥ q, so FIPS 203's input check fails. */
const MLKEM_UNREDUCED = new Uint8Array(1184).fill(0xff);

interface Poison {
  spkX25519?: Uint8Array;
  spkMlkem?: Uint8Array;
  opkX25519?: Uint8Array;
  opkMlkem?: Uint8Array;
}

/** A device with real keys (the helper's are fill bytes), as its account lists it. */
function realDevice(account: typeof peer, deviceId: string, seed: number): TestDevice {
  const d = testDevice(account, deviceId, seed);
  d.credential = {
    ...d.credential,
    x25519Pub: nacl.scalarMult.base(new Uint8Array(32).fill(seed + 1)),
    mlkemPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(seed + 2)).publicKey,
  };
  return d;
}

/** A bundle as the device itself published it: its credential, a prekey IT signed. */
function bundleOf(account: typeof peer, d: TestDevice, seed: number, poison: Poison = {}) {
  const spkFields = {
    suite: CURRENT_SUITE.id,
    sessionSuites: ACCEPTED_SESSION_SUITE_BITS,
    deviceId: d.deviceId,
    spkId: `spk-${d.deviceId}`,
    spkSeq: 1,
    x25519SpkPub: poison.spkX25519 ?? nacl.scalarMult.base(new Uint8Array(32).fill(seed + 5)),
    mlkemSpkPub:
      poison.spkMlkem ?? MlKem.keygenFromSeed(new Uint8Array(64).fill(seed + 6)).publicKey,
    createdAt: d.credential.createdAt,
  };
  const bundle: PrekeyBundle = {
    credential: {
      ...d.credential,
      accountSig: nacl.sign.detached(
        canonicalDeviceCredential(d.credential),
        account.identity.secretKey,
      ),
    },
    deliveryKeys: { x25519Pub: d.delivery.x25519Pub, mlkemPub: d.delivery.mlkemPub },
    signedPrekey: {
      ...spkFields,
      deviceSig: nacl.sign.detached(canonicalSignedPrekey(spkFields), d.secretKey),
    },
    oneTimePrekey: {
      opkId: `opk-${d.deviceId}`,
      x25519OpkPub: poison.opkX25519 ?? nacl.scalarMult.base(new Uint8Array(32).fill(seed + 7)),
      mlkemOpkPub:
        poison.opkMlkem ?? MlKem.keygenFromSeed(new Uint8Array(64).fill(seed + 8)).publicKey,
    },
  };
  return bundle;
}

const peerPhone = realDevice(peer, "peer-phone", 0x30);
const peerPoisoned = realDevice(peer, "peer-poisoned", 0x40);
const peerTablet = realDevice(peer, "peer-tablet", 0x50);
const peerRoster: SignedRoster = next(
  peer,
  next(peer, genesis(peer, peerPhone), { add: [peerPoisoned], by: peerPhone }),
  { add: [peerTablet], by: peerPhone },
);
const myPhone = realDevice(me, "me-phone", 0x70);
const myTablet = realDevice(me, "own-tablet", 0x80);
const myRoster = next(me, genesis(me, myPhone), { add: [myTablet], by: myPhone });

let seed = 0x90;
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
function x25519Pair() {
  const kp = nacl.box.keyPair();
  return { secret: kp.secretKey, public: kp.publicKey };
}

async function fanOut(bundles: Record<string, PrekeyBundle>) {
  const own = (deviceId: string) => deviceId.startsWith("own");
  return encryptDirectMessage(
    {
      plaintext: new Uint8Array([1, 2, 3]),
      targets: Object.keys(bundles).map(deviceId => ({
        userId: own(deviceId) ? me.userId : peer.userId,
        deviceId,
        accountPublicKey: own(deviceId) ? me.identity.publicKey : peer.identity.publicKey,
        roster: own(deviceId) ? myRoster : peerRoster,
      })),
      nowIso: new Date(SERVER_NOW_MS).toISOString(),
      nowMs: SERVER_NOW_MS,
    },
    {
      prekeyBundle: async (_u: string, deviceId: string) => ({
        ok: true as const,
        bundle: bundles[deviceId],
      }),
      sessions: {
        loadVersioned: async () => null,
        // A first contact with every device: no floor, nothing compared.
        floors: {
          marksOf: async () => ({ floor: 1, pqReplacedAt: null, suitesCheckedAt: null }),
        },
      } as never,
      sessionsVia: "fresh",
      domain: "msg",
      selfDeviceId: "me-phone",
      selfIdentity: x25519Pair(),
      selfCredential: async () => new Uint8Array(64).fill(7),
      installSalt: new Uint8Array(16),
      freshRatchetKeys: ratchetKeys,
      freshRatchetKeysS2,
      freshEphemeralKeys: x25519Pair,
      freshOuterSealKeys: () => {
        const kp = nacl.box.keyPair();
        return { x25519SecretKey: kp.secretKey, x25519PublicKey: kp.publicKey };
      },
      serverTime: { nowMs: () => SERVER_NOW_MS },
      servedSignedPrekeyId: async () => {
        throw new Error("no unanswered session on this send");
      },
    },
  );
}

const POISONS: ReadonlyArray<[string, Poison, string]> = [
  [
    "a signed prekey whose ML-KEM key fails the input check",
    { spkMlkem: MLKEM_UNREDUCED },
    "mlkem_spk_pub",
  ],
  [
    "a signed prekey whose X25519 key is of small order",
    { spkX25519: SMALL_ORDER_ZERO },
    "x25519_spk_pub",
  ],
  [
    "a one-time prekey whose X25519 key is of small order",
    { opkX25519: SMALL_ORDER_ONE },
    "x25519_opk_pub",
  ],
  [
    "a one-time prekey whose ML-KEM key fails the input check",
    { opkMlkem: MLKEM_UNREDUCED },
    "mlkem_opk_pub",
  ],
];

describe("an unusable published key refuses that device, and the fan-out goes on", () => {
  it("the probes answer what the exchange and the encapsulation would", () => {
    expect(x25519PublicKeyUsable(SMALL_ORDER_ZERO)).toBe(false);
    expect(x25519PublicKeyUsable(SMALL_ORDER_ONE)).toBe(false);
    expect(x25519PublicKeyUsable(peerPhone.credential.x25519Pub)).toBe(true);
    expect(x25519PublicKeyUsable(new Uint8Array(31))).toBe(false);
    expect(MlKem.publicKeyUsable(MLKEM_UNREDUCED)).toBe(false);
  });

  it("an honest bundle still verifies", () => {
    expect(
      verifyPrekeyBundle(
        bundleOf(peer, peerPhone, 0x30),
        peer.identity.publicKey,
        peerRoster,
        SERVER_NOW_MS,
      ),
    ).toEqual({ ok: true });
  });

  it.each(POISONS)("%s: a named verdict, not a throw", (_n, poison, key) => {
    const verdict = verifyPrekeyBundle(
      bundleOf(peer, peerPoisoned, 0x40, poison),
      peer.identity.publicKey,
      peerRoster,
      SERVER_NOW_MS,
    );
    expect(verdict).toEqual({
      ok: false,
      reason: "prekey-key-invalid",
      detail: expect.stringContaining(key),
    });
  });

  it.each(POISONS)(
    "%s: that device refused by name, the others sealed",
    async (_n, poison, key) => {
      const result = await fanOut({
        "peer-phone": bundleOf(peer, peerPhone, 0x30),
        "peer-poisoned": bundleOf(peer, peerPoisoned, 0x40, poison),
        "peer-tablet": bundleOf(peer, peerTablet, 0x50),
        "own-tablet": bundleOf(me, myTablet, 0x80),
      });
      expect([...result.envelopes.keys()].sort()).toEqual([
        "own-tablet",
        "peer-phone",
        "peer-tablet",
      ]);
      expect(result.sessions.map(s => s.peerDeviceId).sort()).toEqual([
        "own-tablet",
        "peer-phone",
        "peer-tablet",
      ]);
      expect(result.refused).toEqual([
        {
          userId: peer.userId,
          deviceId: "peer-poisoned",
          reason: "prekey-key-invalid",
          detail: expect.stringContaining(key),
        },
      ]);
    },
  );

  it("the refusal is final: a peer whose only device is poisoned fails for good, not retried", () => {
    const err = new NoDeviceSealedError("none", [
      { userId: peer.userId, deviceId: "peer-poisoned", reason: "prekey-key-invalid" },
    ]);
    expect(err.isFinal).toBe(true);
  });
});
