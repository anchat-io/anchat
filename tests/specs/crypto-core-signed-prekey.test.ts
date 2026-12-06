/**
 * A signed prekey the NATIVE CORE made, against everyone who has to accept it.
 *
 * The core draws the pair, seals its private halves and signs it; the app builds
 * the signed bytes (`canonicalSignedPrekey`, `prekey-v5`: the suite and the
 * session suites the device accepts are inside them). Three
 * readers must agree it is good:
 *
 *  1. the peer's verifier, `verifyPrekeyBundle`, the only place a prekey
 *     signature is judged (`prekeys-publish` verifies none of it by design);
 *  2. the device itself, which must open the sealed secret it stored
 *     (`openPrekeySecret`, secretStore's format);
 *  3. the server's guard, `prekeys-publish`, which must take the payload.
 *
 * For 2 and 3 (and for `cargo test`) the pair is written ONCE to
 * `tests/vectors/crypto-core-signed-prekey.json`: the Go test
 * `serverless/prekeys-publish/corevector_test.go` runs the handler on the payload
 * and `native/crypto-core/tests/vectors.rs` verifies the signature and opens the
 * blob. Regenerate with CRYPTO_CORE_REGENERATE_SPK=1 (random keys, so the file is
 * rewritten only on purpose).
 *
 * V8 of the suite-2 plan. The file's shape:
 *   suite, session_suites       the pair's suite and its advertisement (`u16` bitmap)
 *   device_public_key, wrap_key, sealed_secret, signed_bytes (hex: the v5 canonical
 *                               bytes, `session_suites` as its decimal string after
 *                               the suite)
 *   publish                     the `prekeys.publish` body the client builds, its
 *                               `signed_prekey` carrying `session_suites`
 *   session_suites_refused      [{ name, session_suites, error }]: sets every reader
 *                               refuses by name — 0 (`no_session_suites`, the shape of
 *                               a v4 prekey) and a bit for a suite nobody knows
 *                               (`unknown_session_suite`); `error` is the TS marker.
 */
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import nacl from "tweetnacl";

import { canonicalDeviceCredential, canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import {
  ACCEPTED_SESSION_SUITE_BITS,
  CURRENT_SUITE,
  MissingSessionSuitesError,
  NO_SESSION_SUITES,
  UNSUPPORTED_SESSION_SUITES,
  UnsupportedSessionSuitesError,
} from "@/data/crypto/v2/cipherSuite";
import { verifyPrekeyBundle, type PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { generateSignedPrekey } from "@/data/crypto/v2/prekeyGeneration";
import { openPrekeySecret } from "@/data/crypto/v2/secretStore";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  genesis,
  next,
  testDevice,
  type TestAccount,
  type TestDevice,
} from "../helpers/rosterChain";

const FILE = resolve(__dirname, "../vectors/crypto-core-signed-prekey.json");

const USER = "11111111-1111-4111-8111-111111111111";
const DEVICE = "device-a";
const SPK_ID = "spk-core-vector";
const SPK_SEQ = 3;
const CREATED_AT = "2026-09-19T00:00:00.000Z";
const NOW = "2026-09-20T12:00:00.000Z";
const WRAP = new Uint8Array(32).fill(0x2c);

const account = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x01));
const deviceSeed = new Uint8Array(32).fill(0x02);
const deviceSigning = nacl.sign.keyPair.fromSeed(deviceSeed);
const deviceX25519Pub = nacl.scalarMult.base(new Uint8Array(32).fill(0x04));
const deviceMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(0x05));
// The delivery key the credential commits to, served beside it.
const delivery = deliveryKeyFromSecrets(
  CURRENT_SUITE.id,
  new Uint8Array(32).fill(0x0a),
  new Uint8Array(64).fill(0x0b),
);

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

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

beforeAll(() => runRngHealthCheck());

interface SpkVector {
  suite: number;
  session_suites: number;
  device_public_key: string;
  wrap_key: string;
  sealed_secret: string;
  signed_bytes: string;
  publish: {
    device_id: string;
    created_at: string;
    signed_prekey: {
      suite: number;
      session_suites: number;
      spk_id: string;
      spk_seq: number;
      x25519_spk_pub: string;
      mlkem_spk_pub: string;
      device_sig: string;
    };
  };
  session_suites_refused: Array<{ name: string; session_suites: number; error: string }>;
}

/** The sets every reader refuses by name (TS here, the Go guard beside it). */
const REFUSED = [
  {
    name: "zero: no session suites, the shape of a v4 prekey",
    session_suites: 0,
    error: NO_SESSION_SUITES,
  },
  // Bit 2 is suite 3, which no build knows. An unknown bit BESIDE a known suite is a later
  // build's set, read and signed as served; alone it names nothing.
  { name: "an unknown bit alone", session_suites: 0x0004, error: UNSUPPORTED_SESSION_SUITES },
];

async function draw() {
  return generateSignedPrekey(DEVICE, SPK_ID, SPK_SEQ, CREATED_AT, deviceSeed, WRAP);
}

if (process.env.CRYPTO_CORE_REGENERATE_SPK === "1") {
  it("writes the vector file (CRYPTO_CORE_REGENERATE_SPK=1)", async () => {
    const spk = await draw();
    const signed = canonicalSignedPrekey({
      suite: spk.suite,
      sessionSuites: spk.sessionSuites,
      deviceId: DEVICE,
      spkId: SPK_ID,
      spkSeq: SPK_SEQ,
      x25519SpkPub: spk.x25519Pub,
      mlkemSpkPub: spk.mlkemPub,
      createdAt: CREATED_AT,
    });
    const vector: SpkVector = {
      suite: spk.suite,
      session_suites: spk.sessionSuites,
      device_public_key: hex(deviceSigning.publicKey),
      wrap_key: hex(WRAP),
      sealed_secret: spk.sealedSecret,
      signed_bytes: hex(signed),
      publish: {
        device_id: DEVICE,
        created_at: CREATED_AT,
        signed_prekey: {
          suite: spk.suite,
          session_suites: spk.sessionSuites,
          spk_id: SPK_ID,
          spk_seq: SPK_SEQ,
          x25519_spk_pub: toBase64(spk.x25519Pub),
          mlkem_spk_pub: toBase64(spk.mlkemPub),
          device_sig: toBase64(spk.deviceSig),
        },
      },
      session_suites_refused: REFUSED,
    };
    writeFileSync(FILE, JSON.stringify(vector, null, 1) + "\n");
  });
}

describe("a signed prekey made by the native core", () => {
  it("is accepted by the peer's bundle verifier", async () => {
    const spk = await draw();
    const peer: TestAccount = {
      userId: USER,
      identity: { publicKey: account.publicKey, secretKey: account.secretKey },
      recovery: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x0a)),
    };
    const served: TestDevice = {
      deviceId: DEVICE,
      credential: credentialFields,
      secretKey: deviceSigning.secretKey,
      ed25519Seed: deviceSeed,
      delivery,
    };
    const approver = testDevice(peer, "device-approver", 0x31);
    const roster = next(peer, genesis(peer, approver), { add: [served], by: approver });
    const bundle: PrekeyBundle = {
      credential: {
        ...credentialFields,
        accountSig: nacl.sign.detached(
          canonicalDeviceCredential(credentialFields),
          account.secretKey,
        ),
      },
      deliveryKeys: { x25519Pub: delivery.x25519Pub, mlkemPub: delivery.mlkemPub },
      signedPrekey: {
        suite: spk.suite,
        sessionSuites: spk.sessionSuites,
        spkId: SPK_ID,
        spkSeq: SPK_SEQ,
        x25519SpkPub: spk.x25519Pub,
        mlkemSpkPub: spk.mlkemPub,
        createdAt: CREATED_AT,
        deviceSig: spk.deviceSig,
      },
    };
    expect(verifyPrekeyBundle(bundle, account.publicKey, roster, Date.parse(NOW))).toEqual({
      ok: true,
    });

    // MUTATION-equivalent: the number is inside the signed bytes, so the same
    // signature does not verify for a bundle that declares another one.
    const other = { ...bundle, signedPrekey: { ...bundle.signedPrekey, spkSeq: SPK_SEQ + 1 } };
    expect(verifyPrekeyBundle(other, account.publicKey, roster, Date.parse(NOW))).toEqual({
      ok: false,
      reason: "bad-prekey-signature",
    });

    // The advertisement is inside the signed bytes too: a set edited by the server
    // (a suite added, or the signed one swapped for another) leaves bytes nobody signed.
    // MUTATION: `sessionSuites` left out of canonicalSignedPrekey — both verify.
    const edits = [0b01, 0b10, 0b11].filter(bits => bits !== spk.sessionSuites);
    expect(edits).toHaveLength(2);
    for (const edited of edits) {
      const steered = {
        ...bundle,
        signedPrekey: { ...bundle.signedPrekey, sessionSuites: edited },
      };
      expect(verifyPrekeyBundle(steered, account.publicKey, roster, Date.parse(NOW))).toEqual({
        ok: false,
        reason: "bad-prekey-signature",
      });
    }

    // A v4 prekey (no advertisement: the server serves 0) and an unknown bit are
    // refused BY NAME, before the signature.
    // MUTATION: the verdict skipped — both read as "bad-prekey-signature".
    const v4 = { ...bundle, signedPrekey: { ...bundle.signedPrekey, sessionSuites: 0 } };
    expect(verifyPrekeyBundle(v4, account.publicKey, roster, Date.parse(NOW))).toMatchObject({
      ok: false,
      reason: "no-session-suites",
    });
    const newer = { ...bundle, signedPrekey: { ...bundle.signedPrekey, sessionSuites: 0b100 } };
    expect(verifyPrekeyBundle(newer, account.publicKey, roster, Date.parse(NOW))).toMatchObject({
      ok: false,
      reason: "unsupported-session-suites",
    });
  });

  it("is signed over prekey-v5 bytes that carry the suite and the accepted session suites", async () => {
    const spk = await draw();
    expect(spk.sessionSuites).toBe(ACCEPTED_SESSION_SUITE_BITS);
    const bytes = canonicalSignedPrekey({
      suite: spk.suite,
      sessionSuites: spk.sessionSuites,
      deviceId: DEVICE,
      spkId: SPK_ID,
      spkSeq: SPK_SEQ,
      x25519SpkPub: spk.x25519Pub,
      mlkemSpkPub: spk.mlkemPub,
      createdAt: CREATED_AT,
    });
    expect(spk.suite).toBe(CURRENT_SUITE.id);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("anchat-prekey-v5");
    // The v4 label is gone, and no v4 bytes are made.
    expect(text).not.toContain("anchat-prekey-v4");
    expect(verifyEd25519Strict(spk.deviceSig, bytes, deviceSigning.publicKey)).toBe(true);
  });

  it.each(REFUSED)("refuses to sign a set no reader accepts: $name", ({ session_suites }) => {
    // MUTATION: the check in canonicalSignedPrekey removed — a prekey nobody may
    // read is signed and published.
    expect(() =>
      canonicalSignedPrekey({
        suite: CURRENT_SUITE.id,
        sessionSuites: session_suites,
        deviceId: DEVICE,
        spkId: SPK_ID,
        spkSeq: SPK_SEQ,
        x25519SpkPub: new Uint8Array(32),
        mlkemSpkPub: new Uint8Array(1184),
        createdAt: CREATED_AT,
      }),
    ).toThrow(session_suites === 0 ? MissingSessionSuitesError : UnsupportedSessionSuitesError);
  });
});

describe("the committed vector (read by cargo test and the Go guard)", () => {
  // Read after the regeneration test above has had its turn.
  let v: SpkVector;
  beforeAll(() => {
    v = JSON.parse(readFileSync(FILE, "utf8")) as SpkVector;
  });

  it("verifies with the TS verifier over the bytes the app builds", () => {
    const sp = v.publish.signed_prekey;
    expect(sp.session_suites).toBe(v.session_suites);
    expect(sp.session_suites).toBe(ACCEPTED_SESSION_SUITE_BITS);
    const rebuilt = canonicalSignedPrekey({
      suite: sp.suite,
      sessionSuites: sp.session_suites,
      deviceId: v.publish.device_id,
      spkId: sp.spk_id,
      spkSeq: sp.spk_seq,
      x25519SpkPub: fromBase64(sp.x25519_spk_pub),
      mlkemSpkPub: fromBase64(sp.mlkem_spk_pub),
      createdAt: v.publish.created_at,
    });
    expect(hex(rebuilt)).toBe(v.signed_bytes);
    expect(
      verifyEd25519Strict(
        fromBase64(sp.device_sig),
        rebuilt,
        Uint8Array.from(Buffer.from(v.device_public_key, "hex")),
      ),
    ).toBe(true);
  });

  it("names the sets every reader refuses, with the marker each refusal carries", () => {
    expect(v.session_suites_refused).toEqual(REFUSED);
    for (const r of v.session_suites_refused) {
      expect(() =>
        canonicalSignedPrekey({
          suite: v.suite,
          sessionSuites: r.session_suites,
          deviceId: DEVICE,
          spkId: SPK_ID,
          spkSeq: SPK_SEQ,
          x25519SpkPub: new Uint8Array(32),
          mlkemSpkPub: new Uint8Array(1184),
          createdAt: CREATED_AT,
        }),
      ).toThrow(r.error);
    }
  });

  it("is sealed so secretStore opens it, and the halves belong to the published keys", () => {
    const sp = v.publish.signed_prekey;
    const secret = openPrekeySecret(
      v.sealed_secret,
      Uint8Array.from(Buffer.from(v.wrap_key, "hex")),
    );
    expect(hex(nacl.scalarMult.base(secret.x25519Priv))).toBe(hex(fromBase64(sp.x25519_spk_pub)));
    expect(hex(MlKem.keygenFromSeed(secret.mlkemSeed).publicKey)).toBe(
      hex(fromBase64(sp.mlkem_spk_pub)),
    );
  });
});
