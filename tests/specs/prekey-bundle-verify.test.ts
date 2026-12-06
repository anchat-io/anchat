/**
 * Prekey bundle verification.
 *
 * Each test is something an untrusted gateway can actually do with a bundle it
 * serves — substitute the credential, splice keys from two devices, replay a
 * revoked device, forge a prekey signature — and asserts the client NAMES it
 * instead of encrypting to it. `prekeys-publish` verifies none of this by
 * design, so this is the only place the guarantee is produced.
 */
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import nacl from "tweetnacl";

import { canonicalDeviceCredential, canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import {
  verifyPrekeyBundle,
  type PrekeyBundle,
  type BundleVerdict,
} from "@/data/crypto/v2/prekeyBundle";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  genesis,
  listing,
  next,
  testDevice,
  type TestAccount,
  type TestDevice,
} from "../helpers/rosterChain";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const USER = "11111111-1111-4111-8111-111111111111";
const DEVICE = "device-a";
const NOW = "2026-09-20T12:00:00.000Z";

const account = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x01));
const gateway = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0xee));
const deviceSigning = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x02));
const otherDeviceSigning = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x03));

const deviceX25519Pub = nacl.scalarMult.base(new Uint8Array(32).fill(0x04));
const deviceMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x05));
// The delivery key the credential commits to, served beside it.
const delivery = deliveryKeyFromSecrets(
  CURRENT_SUITE.id,
  new Uint8Array(32).fill(0x0a),
  new Uint8Array(64).fill(0x0b),
);
const spkX25519Pub = nacl.scalarMult.base(new Uint8Array(32).fill(0x06));
const spkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x07));
const opkX25519Pub = nacl.scalarMult.base(new Uint8Array(32).fill(0x08));
const opkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x09));

const credentialFields = {
  suite: CURRENT_SUITE.id,
  userId: USER,
  deviceId: DEVICE,
  ed25519Pub: deviceSigning.publicKey,
  x25519Pub: deviceX25519Pub,
  mlkemPub: deviceMlkem.publicKey,
  deliveryKeysHash: delivery.hash,
  createdAt: "2026-09-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
};

const spkFields = {
  suite: CURRENT_SUITE.id,
  sessionSuites: 1,
  deviceId: DEVICE,
  spkId: "spk-1",
  spkSeq: 3,
  x25519SpkPub: spkX25519Pub,
  mlkemSpkPub: spkMlkem.publicKey,
  createdAt: "2026-09-19T00:00:00.000Z",
};

/** A bundle as the gateway would serve it, honestly. */
function goodBundle(): PrekeyBundle {
  return {
    credential: {
      ...credentialFields,
      accountSig: nacl.sign.detached(
        canonicalDeviceCredential(credentialFields),
        account.secretKey,
      ),
    },
    deliveryKeys: { x25519Pub: delivery.x25519Pub, mlkemPub: delivery.mlkemPub },
    signedPrekey: {
      ...spkFields,
      deviceSig: nacl.sign.detached(canonicalSignedPrekey(spkFields), deviceSigning.secretKey),
    },
    oneTimePrekey: {
      opkId: "opk-1",
      x25519OpkPub: opkX25519Pub,
      mlkemOpkPub: opkMlkem.publicKey,
    },
  };
}

const peer: TestAccount = {
  userId: USER,
  identity: { publicKey: account.publicKey, secretKey: account.secretKey },
  recovery: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x0a)),
};
/** The served device, as its account's chain lists it. */
const servedDevice: TestDevice = {
  deviceId: DEVICE,
  credential: credentialFields,
  secretKey: deviceSigning.secretKey,
  ed25519Seed: new Uint8Array(32).fill(0x02),
  delivery,
};
const approver = testDevice(peer, "device-approver", 0x31);

/** A chain the peer's account signed, whose head commits to that credential's hash. */
const honestRoster = (): SignedRoster =>
  next(peer, genesis(peer, approver), { add: [servedDevice], by: approver });

function verdict(bundle: PrekeyBundle, roster = honestRoster(), now = NOW): BundleVerdict {
  return verifyPrekeyBundle(bundle, account.publicKey, roster, Date.parse(now));
}

describe("prekey bundle verification", () => {
  it("accepts a bundle the account signed and the roster lists", () => {
    expect(verdict(goodBundle())).toEqual({ ok: true });
  });

  it("accepts a bundle whose one-time prekey pool was exhausted", () => {
    const bundle = goodBundle();
    delete bundle.oneTimePrekey;
    expect(verdict(bundle)).toEqual({ ok: true });
  });

  it("refuses delivery keys the credential does not commit to, by name", () => {
    const bundle = goodBundle();
    // The gateway serves its own delivery key beside a genuine credential.
    const gatewayKey = deliveryKeyFromSecrets(
      CURRENT_SUITE.id,
      new Uint8Array(32).fill(0xab),
      new Uint8Array(64).fill(0xac),
    );
    bundle.deliveryKeys = { x25519Pub: gatewayKey.x25519Pub, mlkemPub: gatewayKey.mlkemPub };
    // MUTATION: drop step 5 of `verifyPrekeyBundle` — deposits would be sealed to the gateway.
    expect(verdict(bundle)).toEqual({ ok: false, reason: "delivery-keys-mismatch" });
    // A commitment swapped with them is a credential nobody signed.
    bundle.credential.deliveryKeysHash = gatewayKey.hash;
    expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-credential-signature" });
  });

  it("refuses a credential the account did not sign", () => {
    const bundle = goodBundle();
    bundle.credential.accountSig = nacl.sign.detached(
      canonicalDeviceCredential(credentialFields),
      gateway.secretKey,
    );
    expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-credential-signature" });
  });

  it("refuses keys spliced from two credentials, because one signature covers all three", () => {
    const bundle = goodBundle();
    // Same account signature, but the X25519 key swapped for the gateway's.
    bundle.credential.x25519Pub = nacl.scalarMult.base(new Uint8Array(32).fill(0xaa));
    expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-credential-signature" });
  });

  it("refuses a credential the roster does not list", () => {
    const bundle = goodBundle();
    // The roster commits to a different credential under the same device id.
    const rosterOfSomeoneElse = genesis(peer, testDevice(peer, DEVICE, 0x32));
    expect(verdict(bundle, rosterOfSomeoneElse)).toEqual({
      ok: false,
      reason: "credential-mismatch",
    });
  });

  it("names the device by its keys, and judges its lapse by the roster's window", () => {
    // A renewal keeps the keys and moves the window, so the copy presented may
    // be from before or after the one the roster lists: the same device.
    const roster = honestRoster();
    const entry = roster.devices.find(d => d.deviceId === DEVICE)!;
    const bent = (over: Partial<typeof entry>) => ({
      ...roster,
      devices: roster.devices.map(d => (d.deviceId === DEVICE ? { ...d, ...over } : d)),
    });
    // MUTATION: matching on the credential hash refuses a renewal as a
    // mismatch — final for the first message of a device that just renewed.
    expect(
      verdict(
        goodBundle(),
        bent({ credHash: new Uint8Array(32), credExpiresAt: "2026-12-31T00:00:00.000Z" }),
      ),
    ).toEqual({ ok: true });
    // MUTATION: judging the presented copy's window lets a device the roster
    // says lapsed pass on a copy from before.
    expect(verdict(goodBundle(), bent({ credExpiresAt: "2026-09-20T00:00:00.000Z" }))).toEqual({
      ok: false,
      reason: "credential-expired",
    });
    // Other keys under the id are another device.
    expect(verdict(goodBundle(), bent({ keysHash: new Uint8Array(32) }))).toEqual({
      ok: false,
      reason: "credential-mismatch",
    });
  });

  it("refuses a device the roster never admitted", () => {
    const bundle = goodBundle();
    const emptyRoster = listing(peer, ["some-other-device"]);
    expect(verdict(bundle, emptyRoster)).toEqual({ ok: false, reason: "device-not-in-roster" });
  });

  it("refuses a revoked device even though its credential still verifies", () => {
    const bundle = goodBundle();
    const revokedRoster = next(peer, honestRoster(), { remove: [DEVICE], by: approver });
    expect(verdict(bundle, revokedRoster)).toEqual({ ok: false, reason: "device-revoked" });
  });

  it("refuses an expired credential", () => {
    expect(verdict(goodBundle(), honestRoster(), "2027-01-01T00:00:00.000Z")).toEqual({
      ok: false,
      reason: "credential-expired",
    });
  });

  it("refuses a signed prekey the device did not sign", () => {
    const bundle = goodBundle();
    bundle.signedPrekey.deviceSig = nacl.sign.detached(
      canonicalSignedPrekey(spkFields),
      otherDeviceSigning.secretKey,
    );
    expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-prekey-signature" });
  });

  it("refuses a signed prekey whose PQ half was swapped, because one signature covers both", () => {
    const bundle = goodBundle();
    bundle.signedPrekey.mlkemSpkPub = MlKem.keygenFromSeed(new Uint8Array(64).fill(0xbb)).publicKey;
    expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-prekey-signature" });
  });

  it("refuses a replayed signed prekey presented under another id", () => {
    // The signature covers spk_id, so a retired prekey cannot be
    // re-served as the current one under a fresh id.
    const bundle = goodBundle();
    bundle.signedPrekey.spkId = "spk-2";
    expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-prekey-signature" });
  });

  it("refuses a key of the wrong length instead of hashing whatever arrived", () => {
    const bundle = goodBundle();
    bundle.signedPrekey.mlkemSpkPub = new Uint8Array(32);
    const result = verdict(bundle);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "malformed" });
  });

  describe("the advertisement (anchat-prekey-v5)", () => {
    it("is inside the signed bytes: a set edited in flight leaves bytes nobody signed", () => {
      // MUTATION: sessionSuites dropped from canonicalSignedPrekey — the server could
      // add suite 2 to an old build's prekey, or take suite 2 away from a new one.
      for (const edited of [0b11, 0b10]) {
        const bundle = goodBundle();
        bundle.signedPrekey.sessionSuites = edited;
        expect(verdict(bundle)).toEqual({ ok: false, reason: "bad-prekey-signature" });
      }
    });

    it("refuses a v4 prekey by name: no set (0, the server's default for an older row)", () => {
      // MUTATION: the verdict removed — a v4 prekey reads as a bad signature, and a
      // log cannot tell an older shape from a forgery.
      const bundle = goodBundle();
      bundle.signedPrekey.sessionSuites = 0;
      expect(verdict(bundle)).toMatchObject({ ok: false, reason: "no-session-suites" });
      expect((verdict(bundle) as { detail: string }).detail).toContain("NO_SESSION_SUITES");
    });

    it("refuses a set naming no suite this build knows, by name", () => {
      // MUTATION: the verdict removed — a later generation's prekey reads as a bad signature.
      for (const bits of [0b100, 0x8000, 0x10000]) {
        const bundle = goodBundle();
        bundle.signedPrekey.sessionSuites = bits;
        expect(verdict(bundle)).toMatchObject({
          ok: false,
          reason: bits > 0xffff ? "no-session-suites" : "unsupported-session-suites",
        });
      }
    });

    it("keeps a bit this build does not know beside one it knows", () => {
      // A later build introduces a suite by advertising {2, 3}: a {2} build still talks to it,
      // and the set is verified as it was signed, raw.
      // MUTATION: an unknown bit refused — a `{2, 3}` prekey is unreadable to every `{2}` build.
      for (const bits of [0b110, 0x8002]) {
        const fields = { ...spkFields, sessionSuites: bits };
        const bundle = goodBundle();
        bundle.signedPrekey = {
          ...fields,
          deviceSig: nacl.sign.detached(canonicalSignedPrekey(fields), deviceSigning.secretKey),
        };
        expect(verdict(bundle)).toEqual({ ok: true });
      }
    });

    it("accepts a device that advertises suite 2 alone, or both", () => {
      for (const bits of [0b10, 0b11]) {
        const fields = { ...spkFields, sessionSuites: bits };
        const bundle = goodBundle();
        bundle.signedPrekey = {
          ...fields,
          deviceSig: nacl.sign.detached(canonicalSignedPrekey(fields), deviceSigning.secretKey),
        };
        expect(verdict(bundle)).toEqual({ ok: true });
      }
    });
  });
});
