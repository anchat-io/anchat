/**
 * Suite 2 in the registry, and the suite's SCOPE.
 *
 * Suite 2 is a SESSION suite: its primitives are suite 1's plus the ML-KEM braid,
 * and only a pairwise session runs the braid. So the registry knows it, and a
 * reader of any other object refuses it by a name of its own — `SuiteScopeError`
 * (`[SUITE_SCOPE]`), the TS twin of the functions' `wrong_scope` — never as
 * unknown (the build knows it), missing, or a swap. Nothing selects it yet:
 * `CURRENT_SUITE` is suite 1, and every writer refuses suite 2.
 *
 * RULE FOR THIS FILE: every assertion traces to the stated scope of a suite or to the registry's own
 * invariants in `cipherSuite.ts`, and each MUTATION line names what its removal
 * breaks.
 */
import nacl from "tweetnacl";

import { mapCoreError } from "@/data/crypto/core/errors";
import { mapFileCryptoError } from "@/data/crypto/core/files";
import {
  CURRENT_SUITE,
  declinedSuiteError,
  isSuiteKnown,
  KNOWN_SUITES,
  MissingSuiteError,
  requireKnownSuite,
  requireSessionSuite,
  SUITE_SCOPE,
  SuiteScopeError,
  suiteByte,
  suiteSpec,
  UnsupportedSuiteError,
} from "@/data/crypto/v2/cipherSuite";
import { canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import { decodeCredential, encodeCredential } from "@/data/crypto/v2/credentialWire";
import { checkDepositFraming, DEPOSIT_WIRE_VERSION } from "@/data/crypto/v2/deposit";
import { DEPOSIT_CLASS_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { DM_EVENT_SUITE } from "@/data/crypto/v2/dmEvent";
import { parseRosterBlob, serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { verifyPrekeyBundle, type PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import {
  WIRE_CONTROL_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { parseOwedSession } from "@/infrastructure/auth/sessionBindingProof";
import { genesis, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const SUITE_2 = 2;
const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
const phone = testDevice(alice, "ios-phone", 0x21);

describe("the registry knows suite 2, as a session suite", () => {
  it("lists suite 2 beside suite 1, with its scope and its facts", () => {
    const two = suiteSpec(SUITE_2);
    expect(isSuiteKnown(SUITE_2)).toBe(true);
    expect(two).toMatchObject({
      id: 2,
      scope: "session",
      dh: "X25519",
      aead: "XSalsa20-Poly1305",
      kdf: "HKDF-SHA-256",
      signature: "Ed25519",
      // Its own control size, and the certificate's real worst case kept.
      controlBytes: 1408,
      controlExtensionsReserveBytes: 340,
      // 24 nonce + 326 plaintext + 16 tag.
      sealedHeaderBytes: 366,
    });
    expect(two!.kem).toContain("ML-KEM-768");
    expect(suiteSpec(1)!.scope).toBe("every-object");
    // The spec reads the facts file the functions read, never its own copy.
    // MUTATION: a size written into the spec by hand — the functions and the
    // registry would disagree the day one of them moves.
    for (const s of KNOWN_SUITES) {
      const id = s.id as 1 | 2;
      expect(s.controlBytes).toBe(WIRE_CONTROL_BYTES[id]);
      expect(s.sealedHeaderBytes).toBe(WIRE_SEALED_HEADER_BYTES[id]);
      expect(s.sealedHandshakeBytes).toBe(WIRE_SEALED_HANDSHAKE_BYTES[id]);
    }
  });

  it("selects nothing: every new object is still written under suite 1", () => {
    // MUTATION: CURRENT_SUITE moved to 2 in the registry item — every session
    // would be written under a suite no reader of this build parses yet.
    expect(CURRENT_SUITE.id).toBe(1);
    expect(CURRENT_SUITE.scope).toBe("every-object");
    // A planner's plan form names suite 1; only the seal names its session's.
    expect(DM_EVENT_SUITE).toBe(1);
  });
});

describe("the fourth suite fact: a session suite on an object of another kind", () => {
  it("is SuiteScopeError, by name, apart from unknown and missing", () => {
    let thrown: unknown;
    try {
      requireKnownSuite(SUITE_2, "roster link");
    } catch (err) {
      thrown = err;
    }
    // MUTATION: the scope not checked — a roster link "under suite 2", suite 1's
    // bytes under another number, would be read.
    expect(thrown).toBeInstanceOf(SuiteScopeError);
    expect(thrown).not.toBeInstanceOf(UnsupportedSuiteError);
    expect(thrown).not.toBeInstanceOf(MissingSuiteError);
    expect((thrown as SuiteScopeError).suite).toBe(2);
    expect((thrown as SuiteScopeError).scope).toBe("session");
    // The marker crosses a boundary that keeps only the message.
    expect((thrown as Error).message).toContain(`[${SUITE_SCOPE}]`);
    // The other three facts are unchanged.
    expect(requireKnownSuite(1, "x")).toBe(1);
    expect(() => requireKnownSuite(9, "x")).toThrow(UnsupportedSuiteError);
    expect(() => requireKnownSuite(0, "x")).toThrow(MissingSuiteError);
  });

  it("is never written: the writer's byte refuses a session suite", () => {
    // MUTATION: suiteByte reading the session scope — a credential, a blob or a
    // ratchet header could be written under suite 2 before its parser exists.
    expect(() => suiteByte(SUITE_2)).toThrow(SuiteScopeError);
    expect(suiteByte(1)).toBe(1);
  });

  it("is read by a session object's reader: requireSessionSuite takes either scope", () => {
    expect(requireSessionSuite(1, "ratchet header")).toBe(1);
    expect(requireSessionSuite(SUITE_2, "ratchet header")).toBe(2);
    // MUTATION: the session reader skipping the registry — an unknown or absent
    // suite would be read as a session suite.
    expect(() => requireSessionSuite(9, "ratchet header")).toThrow(UnsupportedSuiteError);
    expect(() => requireSessionSuite(undefined, "ratchet header")).toThrow(MissingSuiteError);
    expect(() => requireSessionSuite(1.5, "ratchet header")).toThrow(MissingSuiteError);
  });

  it("names the suite the native core declines by the registry's fact", () => {
    expect(declinedSuiteError(9, "seal")).toBeInstanceOf(UnsupportedSuiteError);
    expect(declinedSuiteError(SUITE_2, "seal")).toBeInstanceOf(SuiteScopeError);
    expect(declinedSuiteError(1, "seal")).toBeNull();
    const tagged = (suite: number) => ({ tag: "SuiteUnsupported", inner: { suite } });
    // MUTATION: every declined suite mapped to UnsupportedSuiteError — a session
    // suite on a seal would tell the user to update an app that is current.
    expect(mapCoreError(tagged(SUITE_2))).toBeInstanceOf(SuiteScopeError);
    expect(mapCoreError(tagged(9))).toBeInstanceOf(UnsupportedSuiteError);
    // A suite this build reads on every object, declined by the core: the two
    // disagree, which is a fault named as one, not a suite fact.
    expect(mapCoreError(tagged(1))).toMatchObject({ kind: "SuiteUnsupported" });
  });

  it("names a sealed file's declared session suite as the scope, not as an edit", () => {
    const fileError = (declared: number) => ({
      [Symbol.for("typeName")]: "FileCryptoError",
      tag: "UnexpectedSuite",
      inner: { declared, expected: 1 },
    });
    // MUTATION: `isSuiteKnown(declared)` alone — suite 2 on a file read as a
    // suite-1 file edited in flight (SuiteMismatchError).
    expect(mapFileCryptoError(fileError(SUITE_2))).toBeInstanceOf(SuiteScopeError);
    expect(mapFileCryptoError(fileError(9))).toBeInstanceOf(UnsupportedSuiteError);
  });
});

describe("every reader of an object that is not a session's refuses suite 2 by that name", () => {
  it("a device credential's suite byte", () => {
    const wire = encodeCredential(signDeviceCredential(phone.credential, alice.identity));
    wire[1] = SUITE_2;
    expect(() => decodeCredential(wire)).toThrow(SuiteScopeError);
  });

  it("a deposit's suite byte (sealed to a device's delivery key, never a session)", () => {
    const blob = new Uint8Array(DEPOSIT_CLASS_BYTES);
    blob[0] = DEPOSIT_WIRE_VERSION;
    blob[1] = 1;
    expect(checkDepositFraming(blob)).toBe(1);
    // MUTATION: the framing check reading isSuiteKnown — the mailbox's `wrong_scope`
    // and this reader would name one deposit two ways.
    blob[1] = SUITE_2;
    expect(() => checkDepositFraming(blob)).toThrow(SuiteScopeError);
  });

  it("a roster link's suite field", () => {
    const g = genesis(alice, phone);
    const blob = JSON.parse(serializeRosterBlob(g)) as Record<string, unknown>;
    blob.suite = SUITE_2;
    expect(() =>
      parseRosterBlob(JSON.stringify(blob), toBase64(g.accountSig), toBase64(g.cosig)),
    ).toThrow(SuiteScopeError);
  });

  it("a prekey bundle: the credential's or the signed prekey's suite is the verdict wrong-scope", () => {
    const credential = signDeviceCredential(phone.credential, alice.identity);
    const spkFields = {
      suite: CURRENT_SUITE.id,
      sessionSuites: 1,
      deviceId: phone.deviceId,
      spkId: "spk-1",
      spkSeq: 1,
      x25519SpkPub: new Uint8Array(32).fill(3),
      mlkemSpkPub: new Uint8Array(1184).fill(4),
      createdAt: "2026-09-19T00:00:00.000Z",
    };
    const good = (): PrekeyBundle => ({
      credential,
      deliveryKeys: { x25519Pub: phone.delivery.x25519Pub, mlkemPub: phone.delivery.mlkemPub },
      signedPrekey: {
        ...spkFields,
        deviceSig: nacl.sign.detached(canonicalSignedPrekey(spkFields), phone.secretKey),
      },
    });
    const verdict = (b: PrekeyBundle) =>
      verifyPrekeyBundle(
        b,
        alice.identity.publicKey,
        genesis(alice, phone),
        Date.parse("2026-09-26T00:00:00.000Z"),
      );
    expect(verdict(good())).toEqual({ ok: true });
    // MUTATION: the verdict not naming the scope — SuiteScopeError escapes the
    // verdict and the send fails as a crash instead of a final refusal.
    const c = good();
    c.credential = { ...c.credential, suite: SUITE_2 };
    expect(verdict(c)).toMatchObject({ ok: false, reason: "wrong-scope" });
    const s = good();
    s.signedPrekey = { ...s.signedPrekey, suite: SUITE_2 };
    expect(verdict(s)).toMatchObject({ ok: false, reason: "wrong-scope" });
  });

  it("the keys a server kept for a removed device", () => {
    const wire = (suite: number) => ({
      device_id: "ios-gone",
      session_device_id: "A".repeat(43),
      binding_sig: toBase64(new Uint8Array(64).fill(1)),
      session_key_sig: "sig",
      session_key_jwk: "jwk",
      device_keys: {
        suite,
        ed25519_pub: toBase64(new Uint8Array(32).fill(1)),
        x25519_pub: toBase64(new Uint8Array(32).fill(2)),
        mlkem_pub: toBase64(new Uint8Array(1184).fill(3)),
      },
    });
    expect(parseOwedSession(wire(1))).toMatchObject({ ok: true });
    // MUTATION: `isSuiteKnown` alone — keys "under suite 2" pass as a device's.
    expect(parseOwedSession(wire(SUITE_2))).toMatchObject({
      ok: false,
      reason: expect.stringContaining(`[${SUITE_SCOPE}]`),
    });
  });
});
