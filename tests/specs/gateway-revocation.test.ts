/**
 * Is the gateway's "this device was revoked" true?
 * The statement a revoker attaches, the check a removed phone makes
 * of it with NO database, the signature check a platform without WebCrypto
 * needs, and the judge that decides whether the phone erases.
 *
 * Real keys throughout: the statement is signed under the account's real
 * Ed25519 key, the roster head it is made from is a real signed chain, and the
 * judge runs the SDK's own `verifyDeviceRevocation` over a revoker's proof
 * signed with a real P-256 key.
 *
 * The attacker these specs think like is a scripted one that controls the
 * gateway's answer: it replays a genuine statement onto another phone, account,
 * namespace or device, hands back a forgery, a truncated or oversized string,
 * or an old statement after the phone was re-admitted.
 */
import { webcrypto } from "node:crypto";
import { p256 } from "@noble/curves/p256";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import {
  SDKError,
  RevokedDeviceError,
  deviceIdOf,
  deviceProofMessage,
  type DeviceRevocation,
} from "@orama-network/orama";

import { toBase64 } from "@/data/crypto/utils/encoding";
import { signWithAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import {
  LABEL_DEVICE_REMOVAL,
  LABEL_ROSTER_ACCOUNT,
  canonicalBytes,
  canonicalDeviceRemoval,
} from "@/data/crypto/v2/canonical";
import {
  MAX_EVIDENCE_BYTES,
  encodeRemovalEvidence,
  verifyRemovalEvidence,
  type OwnIdentityForRemoval,
} from "@/infrastructure/auth/revocationEvidence";
import {
  judgeGatewayRevocation,
  type RevocationJudgeDeps,
} from "@/infrastructure/auth/gatewayRevocation";
import { verifyRevocationSignature } from "@/infrastructure/auth/revocationSignature";
import type { ThisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import { genesis, next, testAccount, testDevice, wireOf } from "../helpers/rosterChain";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const NAMESPACE = "example-ns";
/** The removed install's gateway device id: the thumbprint of its Keychain key. */
const OWN_DID = "did-of-this-install";
const SIGNED_AT = "2026-10-31T12:00:00.000Z";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x44);
const mallory = testAccount("22222222-2222-4222-8222-222222222222", 0x45);
const keep = testDevice(alice, "ios-KEEP", 0x61);
const gone = testDevice(alice, "android-GONE", 0x62);
const other = testDevice(alice, "ios-OTHER", 0x63);

const g = genesis(alice, keep);
const v2 = next(alice, g, { add: [gone, other], by: keep });
/** The link that removed `gone`: signed by `keep`, under the account's key. */
const removal = next(alice, v2, { remove: [gone.deviceId], by: keep });

/** The statement `keep` attaches when it ends the gateway session of `gone`'s install. */
function statement(over: Partial<Parameters<typeof encodeRemovalEvidence>[0]> = {}) {
  return encodeRemovalEvidence(
    {
      namespace: NAMESPACE,
      userId: alice.userId,
      gatewayDeviceId: OWN_DID,
      deviceId: gone.deviceId,
      head: wireOf(removal),
      removal: "in-head",
      signedAt: SIGNED_AT,
      ...over,
    },
    alice.identity,
  );
}

/** What a removed phone knows with no database: the seed's key, its Keychain key, the namespace. */
const dbLess = (over: Partial<OwnIdentityForRemoval> = {}): OwnIdentityForRemoval => ({
  namespace: NAMESPACE,
  gatewayDeviceId: OWN_DID,
  accountPublicKey: alice.identity.publicKey,
  userId: null,
  deviceId: null,
  ...over,
});

/** The same signed bytes under an arbitrary body: a statement forged field by field. */
function resigned(body: Record<string, unknown>, signer = alice) {
  const sig = signWithAccountIdentity(
    canonicalDeviceRemoval({
      suite: body.suite as number,
      namespace: body.namespace as string,
      userId: body.user_id as string,
      gatewayDeviceId: body.did as string,
      deviceId: body.device_id as string,
      rosterVersion: body.roster_version as number,
      signedAt: body.signed_at as string,
    }),
    signer.identity,
  );
  return JSON.stringify({ ...body, sig: toBase64(sig) });
}

// ---------------------------------------------------------------------------

describe("the statement a revoker attaches", () => {
  it("is the account's signature over the removed install's two ids, the namespace and the roster", () => {
    const text = statement();
    expect(JSON.parse(text)).toMatchObject({
      kind: "anchat-device-removal-v2",
      namespace: NAMESPACE,
      user_id: alice.userId,
      did: OWN_DID,
      device_id: gone.deviceId,
      roster_version: removal.rosterVersion,
      signed_at: SIGNED_AT,
    });
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(
      [
        "did",
        "device_id",
        "kind",
        "namespace",
        "roster_version",
        "sig",
        "signed_at",
        "suite",
        "user_id",
      ].sort(),
    );
    // Small: a signed fact, not a roster. The gateway keeps 16 KiB at most.
    expect(new TextEncoder().encode(text).length).toBeLessThan(600);
  });

  it("is refused at the source for a device the recorded roster lists as one that stands", () => {
    // MUTATION: no check on encode — the account's key vouches for a removal it never recorded.
    expect(() => statement({ head: wireOf(v2) })).toThrow(/as a device that stands/);
    expect(() => statement({ deviceId: other.deviceId })).toThrow(/as a device that stands/);
    // Whatever record the caller names: a standing device is never removed.
    expect(() => statement({ head: wireOf(v2), removal: "cleared" })).toThrow(
      /as a device that stands/,
    );
  });

  it("is refused at the source for a removal said to be in the head that the head does not list", () => {
    // `keep`'s own head after the device was cleared from "Removed".
    const clearedHead = next(alice, removal, { clear: [gone.deviceId], by: keep });
    // MUTATION: the head's revoked set not consulted for `in-head`.
    expect(() => statement({ head: wireOf(clearedHead) })).toThrow(/does not list/);
  });

  it('is signed for a device cleared from "Removed", resting on the chain\'s record of it', () => {
    // The removal is still a fact of the chain after "clear revoked entry";
    // the head's version is one the chain reached after it.
    const clearedHead = next(alice, removal, { clear: [gone.deviceId], by: keep });
    const text = statement({ head: wireOf(clearedHead), removal: "cleared" });
    // MUTATION: the head's revoked set required whatever the record — the
    // statement throws, and so did every run of the ender that met one.
    expect(JSON.parse(text)).toMatchObject({
      device_id: gone.deviceId,
      did: OWN_DID,
      roster_version: clearedHead.rosterVersion,
    });
    // And the removed phone, with no database, believes it.
    expect(verifyRemovalEvidence(text, dbLess()).ok).toBe(true);
  });

  it("is refused at the source from another account's roster", () => {
    expect(() => statement({ userId: mallory.userId })).toThrow(/another account/);
  });

  it("is refused at the source with no gateway device to name, or a time that is no instant", () => {
    expect(() => statement({ gatewayDeviceId: "" })).toThrow(/no gateway device/);
    expect(() => statement({ signedAt: "yesterday" })).toThrow(/strict time/);
  });

  it("is refused at the source when it is over what the gateway keeps, never cut short", () => {
    expect(() => statement({ namespace: "n".repeat(MAX_EVIDENCE_BYTES) })).toThrow(
      /over the 16384/,
    );
  });

  it("is domain-separated: its bytes are not those of any roster or credential structure", () => {
    const fields = {
      suite: CURRENT_SUITE.id,
      namespace: NAMESPACE,
      userId: alice.userId,
      gatewayDeviceId: OWN_DID,
      deviceId: gone.deviceId,
      rosterVersion: 3,
      signedAt: SIGNED_AT,
    };
    // Length-framed, label first.
    const bytes = canonicalDeviceRemoval(fields);
    expect(bytes).toEqual(
      canonicalBytes([
        LABEL_DEVICE_REMOVAL,
        CURRENT_SUITE.id,
        NAMESPACE,
        alice.userId,
        OWN_DID,
        gone.deviceId,
        3,
        SIGNED_AT,
      ]),
    );
    expect(LABEL_DEVICE_REMOVAL).not.toBe(LABEL_ROSTER_ACCOUNT);
    // Moving a boundary between two fields moves the bytes (no ambiguous concatenation).
    expect(
      canonicalDeviceRemoval({
        ...fields,
        gatewayDeviceId: "did-of-this-",
        deviceId: "installandroid-GONE",
      }),
    ).not.toEqual(bytes);
    expect(() => canonicalDeviceRemoval({ ...fields, rosterVersion: 0 })).toThrow(/positive/);
  });
});

describe("the check a removed phone makes of it, with no database", () => {
  const good = statement();

  it("holds from the seed's key and the Keychain key alone", () => {
    // MUTATION: the check asks for the AnChat device id or the user id.
    expect(verifyRemovalEvidence(good, dbLess())).toEqual({
      ok: true,
      statement: {
        deviceId: gone.deviceId,
        rosterVersion: removal.rosterVersion,
        signedAt: SIGNED_AT,
      },
      checked: { userId: false, deviceId: false },
    });
  });

  it("also compares the account and the AnChat device when the phone knows them, and says so", () => {
    expect(
      verifyRemovalEvidence(good, dbLess({ userId: alice.userId, deviceId: gone.deviceId })),
    ).toMatchObject({ ok: true, checked: { userId: true, deviceId: true } });
  });

  it("does not hold for another install's gateway device: a genuine statement replayed onto it", () => {
    // MUTATION: the did not compared — the statement about one removed phone
    // erases every phone the gateway points it at.
    expect(
      verifyRemovalEvidence(good, dbLess({ gatewayDeviceId: "did-of-another-phone" })),
    ).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the statement names another gateway device than this install's",
    });
  });

  it("does not hold after the phone was re-admitted: a new key is a new did", () => {
    // The removed phone joins again: its Keychain key was forgotten and a new
    // one made, so its did is new (a revoked key never signs in again). The old
    // statement names the old one.
    expect(
      verifyRemovalEvidence(good, dbLess({ gatewayDeviceId: "did-after-readmission" })),
    ).toMatchObject({ ok: false, kind: "invalid" });
    // And with its database open, the re-admitted install's AnChat id is new too.
    expect(verifyRemovalEvidence(good, dbLess({ deviceId: "android-GONE-v2" }))).toMatchObject({
      ok: false,
      kind: "invalid",
    });
  });

  it("does not hold under another account's key: a gateway cannot sign for the account", () => {
    expect(
      verifyRemovalEvidence(good, dbLess({ accountPublicKey: mallory.identity.publicKey })),
    ).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the statement's signature does not verify under this account's key",
    });
    // A forgery by someone who holds a different seed, naming Alice's phone.
    const forged = resigned(JSON.parse(good), mallory);
    expect(verifyRemovalEvidence(forged, dbLess())).toMatchObject({ ok: false, kind: "invalid" });
  });

  it("does not hold for another namespace: one seed signs in to several", () => {
    // MUTATION: the namespace not compared.
    expect(verifyRemovalEvidence(good, dbLess({ namespace: "anchat-prod" }))).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the statement is for another namespace",
    });
  });

  it("does not hold for another account's user id, when the phone knows its own", () => {
    expect(verifyRemovalEvidence(good, dbLess({ userId: mallory.userId }))).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the statement is of another account",
    });
  });

  it("does not hold for another of the account's AnChat devices, when the phone knows its own", () => {
    // The revoker's session table paired this did with a device that is not this
    // install's: a phone with its database catches it.
    expect(verifyRemovalEvidence(good, dbLess({ deviceId: other.deviceId }))).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the statement names another AnChat device than this install's",
    });
  });

  it("does not hold when any signed field is changed after signing", () => {
    const body = JSON.parse(good) as Record<string, unknown>;
    for (const [field, value] of [
      ["device_id", "android-OTHER"],
      ["roster_version", 99],
      ["signed_at", "2030-01-01T00:00:00.000Z"],
      ["user_id", mallory.userId],
    ] as const) {
      // MUTATION: a field left out of the signed bytes.
      expect({
        field,
        v: verifyRemovalEvidence(JSON.stringify({ ...body, [field]: value }), dbLess()),
      }).toMatchObject({ v: { ok: false, kind: "invalid" } });
    }
  });

  it("does not hold when the did or the namespace was swapped after signing", () => {
    // The statement was made for another install, and its body now names this
    // one: the compare passes, the signature is the only thing that can say no.
    // MUTATION: the did, or the namespace, left out of the signed bytes.
    const body = JSON.parse(good) as Record<string, unknown>;
    expect(
      verifyRemovalEvidence(
        JSON.stringify({ ...body, did: "did-of-the-victim" }),
        dbLess({ gatewayDeviceId: "did-of-the-victim" }),
      ),
    ).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the statement's signature does not verify under this account's key",
    });
    expect(
      verifyRemovalEvidence(
        JSON.stringify({ ...body, namespace: "anchat-prod" }),
        dbLess({ namespace: "anchat-prod" }),
      ),
    ).toMatchObject({ ok: false, kind: "invalid" });
  });

  it("does not hold for a signature made over a roster's bytes, or any other label", () => {
    // The account key signs rosters. A signature over the SAME fields under the
    // roster's label is not a removal statement.
    const body = JSON.parse(good) as Record<string, unknown>;
    const otherLabel = signWithAccountIdentity(
      canonicalBytes([
        LABEL_ROSTER_ACCOUNT,
        NAMESPACE,
        alice.userId,
        OWN_DID,
        gone.deviceId,
        removal.rosterVersion,
        SIGNED_AT,
      ]),
      alice.identity,
    );
    expect(
      verifyRemovalEvidence(JSON.stringify({ ...body, sig: toBase64(otherLabel) }), dbLess()),
    ).toMatchObject({ ok: false, kind: "invalid" });
  });

  it("does not hold for the roster link the first form of the evidence was", () => {
    const old = JSON.stringify({
      kind: "anchat-roster-link-v1",
      revoked_device_id: gone.deviceId,
      ...wireOf(removal),
    });
    expect(verifyRemovalEvidence(old, dbLess())).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the evidence is not a removal statement",
    });
  });

  it("does not hold with a field the signature does not cover, or one missing", () => {
    const body = JSON.parse(good) as Record<string, unknown>;
    expect(
      verifyRemovalEvidence(JSON.stringify({ ...body, note: "trust me" }), dbLess()),
    ).toMatchObject({ ok: false, kind: "invalid" });
    const { sig: _sig, ...unsigned } = body;
    expect(verifyRemovalEvidence(JSON.stringify(unsigned), dbLess())).toMatchObject({
      ok: false,
      kind: "invalid",
    });
  });

  it("does not hold for a signature that is not 64 bytes of canonical base64", () => {
    const body = JSON.parse(good) as { sig: string };
    for (const sig of [
      body.sig.slice(0, 60),
      body.sig + "AAAA",
      body.sig.replace(/=+$/, ""),
      "!!" + body.sig.slice(2),
      "",
    ]) {
      expect({
        sig,
        v: verifyRemovalEvidence(JSON.stringify({ ...body, sig }), dbLess()),
      }).toMatchObject({ v: { ok: false, kind: "invalid" } });
    }
  });

  it("is a verdict, not an exception, for a string cut short, not JSON, or the wrong shape", () => {
    // Truncated at every length: never throws, never holds.
    for (let n = 1; n < good.length; n += 7) {
      expect(verifyRemovalEvidence(good.slice(0, n), dbLess())).toMatchObject({
        ok: false,
        kind: "invalid",
      });
    }
    for (const bad of [
      "<html>",
      "null",
      "[]",
      '"statement"',
      "7",
      "{}",
      JSON.stringify({ kind: "x" }),
    ]) {
      expect({ bad, v: verifyRemovalEvidence(bad, dbLess()) }).toMatchObject({
        v: { ok: false, kind: "invalid" },
      });
    }
  });

  it("is a verdict for an evidence over what the gateway keeps, before it is read", () => {
    const huge = JSON.stringify({ ...JSON.parse(good), pad: "x".repeat(MAX_EVIDENCE_BYTES) });
    expect(verifyRemovalEvidence(huge, dbLess())).toEqual({
      ok: false,
      kind: "invalid",
      reason: "the evidence is over the 16384 bytes the gateway keeps",
    });
  });

  it("makes no claim when nothing was attached: absent is not invalid", () => {
    // MUTATION: absent and invalid share one answer — a revoke by an operator is
    // called the gateway's lie, or a lie is called a plain absence.
    expect(verifyRemovalEvidence(null, dbLess())).toEqual({
      ok: false,
      kind: "absent",
      reason: "no evidence attached",
    });
    expect(verifyRemovalEvidence("", dbLess())).toMatchObject({ ok: false, kind: "absent" });
  });

  it("is malformed-field safe: a version of 0, a fraction, a time that is no instant", () => {
    const body = JSON.parse(good) as Record<string, unknown>;
    for (const [field, value] of [
      ["roster_version", 0],
      ["roster_version", 1.5],
      ["roster_version", "3"],
      ["signed_at", "2026-02-30T00:00:00.000Z"],
      ["device_id", ""],
    ] as const) {
      expect({
        field,
        // Refused as a field before any signature is read.
        v: verifyRemovalEvidence(JSON.stringify({ ...body, [field]: value }), dbLess()),
      }).toMatchObject({ v: { ok: false, kind: "invalid" } });
    }
  });
});

// ---------------------------------------------------------------------------

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

describe("the signature check for a platform with no crypto.subtle", () => {
  const sk = p256.utils.randomPrivateKey();
  const uncompressed = p256.getPublicKey(sk, false);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64url(uncompressed.slice(1, 33)),
    y: b64url(uncompressed.slice(33, 65)),
  };
  const message = "anchat revoke message";
  const sign = (m: string) =>
    p256.sign(sha256(new TextEncoder().encode(m)), sk, { prehash: false, lowS: false });

  it("accepts a P-256 signature as r||s and as DER", async () => {
    const sig = sign(message);
    expect(await verifyRevocationSignature(jwk, message, b64url(sig.toCompactRawBytes()))).toBe(
      true,
    );
    expect(await verifyRevocationSignature(jwk, message, b64url(sig.toDERRawBytes()))).toBe(true);
  });

  it("agrees with WebCrypto, which signs what the gateway verifies", async () => {
    // The platform's WebCrypto is the REFERENCE the app's verifier is held to, so it
    // is Node's, not the app's global (which holds only the core's `digest`).
    const subtle = webcrypto.subtle;
    const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const pub = (await subtle.exportKey("jwk", pair.publicKey)) as Record<string, string>;
    const raw = new Uint8Array(
      await subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(message),
      ),
    );
    expect(await verifyRevocationSignature(pub, message, b64url(raw))).toBe(true);
  });

  it("refuses another message, another key, a bent signature and non-base64url", async () => {
    const sig = b64url(sign(message).toCompactRawBytes());
    // MUTATION: a verifier that returns true.
    expect(await verifyRevocationSignature(jwk, message + "!", sig)).toBe(false);
    const otherKey = p256.getPublicKey(p256.utils.randomPrivateKey(), false);
    expect(
      await verifyRevocationSignature(
        { ...jwk, x: b64url(otherKey.slice(1, 33)), y: b64url(otherKey.slice(33, 65)) },
        message,
        sig,
      ),
    ).toBe(false);
    expect(await verifyRevocationSignature(jwk, message, "!!!")).toBe(false);
    expect(await verifyRevocationSignature(jwk, message, b64url(new Uint8Array(64)))).toBe(false);
    expect(await verifyRevocationSignature({ kty: "RSA" }, message, sig)).toBe(false);
    expect(await verifyRevocationSignature({ ...jwk, x: "AA", y: "AA" }, message, sig)).toBe(false);
  });

  it("accepts an Ed25519 signature", async () => {
    const edSk = ed25519.utils.randomPrivateKey();
    const edJwk = { kty: "OKP", crv: "Ed25519", x: b64url(ed25519.getPublicKey(edSk)) };
    const sig = ed25519.sign(new TextEncoder().encode(message), edSk);
    expect(await verifyRevocationSignature(edJwk, message, b64url(sig))).toBe(true);
    expect(await verifyRevocationSignature(edJwk, message + "x", b64url(sig))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

/** A revoker's key, as the gateway records its proof (`revoked_by: "device"`). */
async function proofBy(
  signerSk: Uint8Array,
  revokedDid: string,
  over: { namespace?: string } = {},
) {
  const pub = p256.getPublicKey(signerSk, false);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64url(pub.slice(1, 33)),
    y: b64url(pub.slice(33, 65)),
  };
  const namespace = over.namespace ?? NAMESPACE;
  const iat = 1_700_000_000;
  const id = "proof-1";
  const message = deviceProofMessage("revoke", namespace, revokedDid, iat, id);
  const sig = p256.sign(sha256(new TextEncoder().encode(message)), signerSk, {
    prehash: false,
    lowS: false,
  });
  return {
    namespace,
    device_id: await deviceIdOf(jwk),
    public_key: jwk,
    iat,
    id,
    sig: b64url(sig.toCompactRawBytes()),
  };
}

const refusal = (revocation: Partial<DeviceRevocation> | undefined) =>
  new RevokedDeviceError("this device was revoked", 403, "DEVICE_REVOKED", { revocation });

const base = (over: Partial<DeviceRevocation>): DeviceRevocation => ({
  device_id: OWN_DID,
  revoked_at: "2026-10-30T00:00:00.000Z",
  revoked_by: "device",
  proof: null,
  evidence: null,
  ...over,
});

/** A standing as the phone records it; an admission on the path named (a join by default). */
function standingOf(
  kind: ThisDeviceStanding["kind"],
  path: "genesis" | "join" | "recovery" = "join",
): ThisDeviceStanding {
  if (kind === "admission") {
    return {
      kind,
      admission: {
        user_id: alice.userId,
        device_id: gone.deviceId,
        path,
        status: path === "genesis" ? "needs-words" : path === "join" ? "requested" : "waiting",
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: null,
        created_at: SIGNED_AT,
        updated_at: SIGNED_AT,
      },
    };
  }
  return { kind, at: "2026-10-30T00:00:00.000Z" } as never;
}

function judge(
  deps: Partial<RevocationJudgeDeps> = {},
  standing: ThisDeviceStanding["kind"] | null = "member",
  path: "genesis" | "join" | "recovery" = "join",
) {
  const full: RevocationJudgeDeps = {
    namespace: NAMESPACE,
    sessionDeviceId: async () => OWN_DID,
    // A removed phone with no database: the seed's key, nothing else.
    accountPublicKey: async () => alice.identity.publicKey,
    userId: async () => null,
    deviceId: async () => null,
    standing: async () => (standing === null ? null : standingOf(standing, path)),
    // No key of this install is being retired.
    retiredHere: async () => false,
    verifySignature: verifyRevocationSignature,
    ...deps,
  };
  return (err: unknown) => judgeGatewayRevocation(err, full);
}

describe("judging a DEVICE_REVOKED refusal", () => {
  const evidence = statement();

  it("erases for the account's own statement, with no database and no standing", async () => {
    const otherDevice = p256.utils.randomPrivateKey();
    const err = refusal(base({ proof: await proofBy(otherDevice, OWN_DID), evidence }));
    // The revoker's device is not one this install knows, so its signature is
    // `unproven`; the account's own statement is what holds. This is the phone
    // that was removed while signed out, or reinstalled: no standing to read.
    expect(await judge({}, null)(err)).toEqual({
      act: "erase",
      basis: "account_statement",
      checked: { userId: false, deviceId: false },
    });
  });

  it("erases for a statement from an operator-labelled refusal too: the statement is the proof", async () => {
    // The gateway never reads the evidence; who the revoke is attributed to
    // does not change whether the account signed.
    const j = await judge({}, null)(refusal(base({ revoked_by: "account", evidence })));
    expect(j).toMatchObject({ act: "erase", basis: "account_statement" });
  });

  it("compares the account and the AnChat device when the phone knows them", async () => {
    // A phone signed out with no roster recorded, whose key record names the
    // AnChat device that took this `did`: compared, never skipped.
    const j = await judge(
      {
        userId: async () => alice.userId,
        deviceId: async () => gone.deviceId,
      },
      null,
    )(refusal(base({ revoked_by: "account", evidence })));
    expect(j).toEqual({
      act: "erase",
      basis: "account_statement",
      checked: { userId: true, deviceId: true },
    });
    // A statement about another of the account's devices is not this one's, whatever
    // the standing says: the phone's own device id is not the one it names.
    // MUTATION: the key record's device id not compared — a signed-out phone
    // erases on a statement about another of the account's devices.
    const wrong = await judge(
      {
        deviceId: async () => other.deviceId,
      },
      null,
    )(refusal(base({ revoked_by: "account", evidence })));
    expect(wrong).toMatchObject({
      act: "withhold",
      kind: "claim_does_not_hold",
      gatewayMisbehaving: true,
    });
  });

  it("erases for its own revoke: this install signed it with its own key", async () => {
    const mine = p256.utils.randomPrivateKey();
    const jwkOf = (sk: Uint8Array) => {
      const pub = p256.getPublicKey(sk, false);
      return { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) };
    };
    // The install's gateway id is the thumbprint of the key that signs.
    const myDid = await deviceIdOf(jwkOf(mine));
    const err = refusal(base({ device_id: myDid, proof: await proofBy(mine, myDid) }));
    expect(await judge({ sessionDeviceId: async () => myDid })(err)).toEqual({
      act: "erase",
      basis: "device_proof",
    });
  });

  it("erases nothing for its own revoke of a key it is retiring", async () => {
    // A reinstall retires the key the Keychain kept: it revokes that key's
    // gateway device with the key itself, then deletes it. A refusal met in
    // between — the socket the revoke cut asks for a refresh — is that
    // retirement, not a Forget, and not a removal.
    const kept = p256.utils.randomPrivateKey();
    const pub = p256.getPublicKey(kept, false);
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: b64url(pub.slice(1, 33)),
      y: b64url(pub.slice(33, 65)),
    };
    const keptDid = await deviceIdOf(jwk);
    const err = refusal(base({ device_id: keptDid, proof: await proofBy(kept, keptDid) }));
    const asked: string[] = [];
    // MUTATION: the retirement not asked — the install erases its own seed
    // for revoking a key it was discarding.
    expect(
      await judge({
        sessionDeviceId: async () => keptDid,
        retiredHere: async did => {
          asked.push(did);
          return true;
        },
      })(err),
    ).toEqual({
      act: "withhold",
      kind: "retired_here",
      reason: "this install revoked the key itself, retiring it",
      gatewayMisbehaving: false,
    });
    expect(asked).toEqual([keptDid]);
    // A statement from the account still erases while a key is retired: a
    // removal is signed by ANOTHER device, never by this install's own key.
    const removal = await judge(
      { retiredHere: async () => true },
      null,
    )(refusal(base({ revoked_by: "account", evidence })));
    expect(removal).toMatchObject({ act: "erase", basis: "account_statement" });
  });

  it("withholds, and calls the gateway misbehaving, for a statement that does not hold", async () => {
    const otherDevice = p256.utils.randomPrivateKey();
    const proof = await proofBy(otherDevice, OWN_DID);
    const body = JSON.parse(evidence) as Record<string, unknown>;
    const cases: Array<[string, string]> = [
      ["a forgery by another seed", resigned(body, mallory)],
      ["another install's did", statement({ gatewayDeviceId: "did-of-another-phone" })],
      ["another namespace", statement({ namespace: "anchat-prod" })],
      ["a cut-short string", evidence.slice(0, 120)],
      ["a bent field", JSON.stringify({ ...body, signed_at: "2030-01-01T00:00:00.000Z" })],
      ["an oversized string", "x".repeat(MAX_EVIDENCE_BYTES + 1)],
    ];
    // Whatever the phone's own standing: a statement that does NOT hold erases
    // nothing, not even a join that never became a device.
    for (const standing of ["member", "unknown", "admission", null] as const) {
      for (const [name, bad] of cases) {
        const j = await judge({}, standing as never)(refusal(base({ proof, evidence: bad })));
        // MUTATION: a statement that fails read as one that is merely absent.
        expect({ standing, name, ...j }).toMatchObject({
          standing,
          name,
          act: "withhold",
          kind: "claim_does_not_hold",
          gatewayMisbehaving: true,
        });
      }
    }
  });

  it("withholds without calling the gateway a liar when nothing from the account backs the revoke", async () => {
    for (const standing of ["member", "unknown", "inactive", null] as const) {
      for (const by of ["operator", "function", "account", "unrecorded"] as const) {
        for (const none of [null, ""]) {
          const j = await judge(
            {},
            standing as never,
          )(refusal(base({ revoked_by: by, evidence: none })));
          // MUTATION: an unproven revocation acted on — the gateway's word erases.
          expect({ standing, by, ...j }).toMatchObject({
            standing,
            by,
            act: "withhold",
            kind: "no_statement",
            gatewayMisbehaving: false,
          });
        }
      }
    }
  });

  it("withholds, as 'cannot check', when the phone holds no seed to derive the account key from", async () => {
    const j = await judge({ accountPublicKey: async () => null })(
      refusal(base({ revoked_by: "account", evidence })),
    );
    expect(j).toMatchObject({ act: "withhold", kind: "cannot_check", gatewayMisbehaving: false });
  });

  it("withholds when the install has no device key to say which device it is", async () => {
    const j = await judge({ sessionDeviceId: async () => null })(
      refusal(base({ revoked_by: "operator", evidence })),
    );
    expect(j).toMatchObject({ act: "withhold", kind: "cannot_check", gatewayMisbehaving: false });
  });

  it("withholds, and calls the gateway misbehaving, when the proof it claims does not hold", async () => {
    const otherDevice = p256.utils.randomPrivateKey();
    const good = await proofBy(otherDevice, OWN_DID);
    const cases: Array<[string, Partial<DeviceRevocation>]> = [
      ["no revocation at all", undefined as never],
      ["another device", base({ device_id: "did-of-someone-else", proof: good, evidence })],
      [
        "a bent signature",
        base({ proof: { ...good, sig: b64url(new Uint8Array(64).fill(1)) }, evidence }),
      ],
      [
        "another namespace",
        base({ proof: await proofBy(otherDevice, OWN_DID, { namespace: "other" }), evidence }),
      ],
      ["a proof not by a device", base({ revoked_by: "operator", proof: good, evidence })],
      ["a device with no proof", base({ proof: null, evidence })],
    ];
    for (const [name, revocation] of cases) {
      const j = await judge()(refusal(name === "no revocation at all" ? undefined : revocation));
      // MUTATION: an invalid verdict treated like an unproven one — a good
      // statement attached to a refusal that lies about who it is for would erase.
      expect({ name, ...j }).toMatchObject({
        name,
        act: "withhold",
        kind: "claim_does_not_hold",
        gatewayMisbehaving: true,
      });
    }
  });

  it("erases for what the phone's own verified roster already says, even beside a bad statement", async () => {
    for (const kind of ["removed", "vanished", "displaced", "lapsed"] as const) {
      const j = await judge({}, kind)(refusal(base({ revoked_by: "operator", evidence: null })));
      expect(j).toEqual({ act: "erase", basis: "roster" });
      // Its own record is not the gateway's to contradict.
      expect(
        await judge({}, kind)(refusal(base({ revoked_by: "operator", evidence: "garbage" }))),
      ).toEqual({
        act: "erase",
        basis: "roster",
      });
    }
  });

  it("erases for a phone that never became a device: a join, a recovery, a denied request", async () => {
    // Its device was turned away by `deny_device` (no evidence): it holds only
    // the seed it was signed in with — which the person typed in.
    for (const path of ["join", "recovery"] as const) {
      const j = await judge(
        {},
        "admission",
        path,
      )(refusal(base({ revoked_by: "function", evidence: null })));
      expect({ path, ...j }).toEqual({ path, act: "erase", basis: "not_a_member" });
    }
  });

  it("never erases the phone that is creating the account: it may hold the seed's only copy", async () => {
    // The genesis path, words not confirmed yet: the seed was made HERE, and
    // the person may not have written it down. A gateway that answers
    // DEVICE_REVOKED with no proof — a hostile one, or a seed holder's
    // forged statement — must not destroy the account and its wallet.
    for (const ev of [null, evidence]) {
      const j = await judge(
        {},
        "admission",
        "genesis",
      )(refusal(base({ revoked_by: "account", evidence: ev })));
      // MUTATION: `not_a_member` for every admission path — the only copy of
      // a new account's seed erased on an unproven refusal.
      expect({ ev: ev !== null, ...j }).toMatchObject({
        ev: ev !== null,
        act: "withhold",
        kind: "seed_made_here",
        gatewayMisbehaving: false,
      });
    }
  });

  it("never erases a phone its own roster lists as standing, on any statement", async () => {
    // The scripted attacker holds the seed — a device the account removed, or
    // a phisher it approved and then removed — and so I_acct. It signs a
    // statement naming the victim's install by both its ids, which needs
    // nothing but the seed and the victim's did, and gets the gateway to
    // revoke that did with it attached. Every field holds.
    const forged = encodeRemovalEvidence(
      {
        namespace: NAMESPACE,
        userId: alice.userId,
        gatewayDeviceId: OWN_DID,
        deviceId: keep.deviceId,
        // Any head the forger holds that does not list the victim will do: a
        // seed holder can sign a roster blob, and the statement checks none.
        head: wireOf(next(alice, v2, { remove: [keep.deviceId], by: other })),
        removal: "in-head",
        signedAt: SIGNED_AT,
      },
      alice.identity,
    );
    // Revoked at the gateway by the forger's own active device: its proof is
    // genuine and unknown to the victim (`unproven`), as every removal is.
    const proof = await proofBy(p256.utils.randomPrivateKey(), OWN_DID);
    for (const standing of ["member", "inactive"] as const) {
      const j = await judge(
        { userId: async () => alice.userId, deviceId: async () => keep.deviceId },
        standing,
      )(refusal(base({ proof, evidence: forged })));
      // MUTATION: the statement checked before the standing — the healthy
      // phone erases itself on a seed holder's word.
      expect({ standing, ...j }).toMatchObject({
        standing,
        act: "withhold",
        kind: "contradicts_roster",
        gatewayMisbehaving: false,
      });
    }
    // With no roster recorded on the phone, the same statement is the one
    // proof there is: it erases.
    expect(
      await judge(
        { userId: async () => alice.userId, deviceId: async () => keep.deviceId },
        null,
      )(refusal(base({ proof, evidence: forged }))),
    ).toMatchObject({ act: "erase", basis: "account_statement" });
    // ... and with a database that has recorded no roster yet, as well.
    expect(await judge({}, "unknown")(refusal(base({ proof, evidence: forged })))).toMatchObject({
      act: "erase",
      basis: "account_statement",
    });
  });

  it("reads the revocation the SDK raises, and the base error class carries none", async () => {
    // The SDK builds a RevokedDeviceError from the response body, whose
    // `revocation` becomes `details.revocation`.
    const viaSdk = SDKError.fromResponse(403, {
      code: "DEVICE_REVOKED",
      error: "revoked",
      revocation: base({ revoked_by: "operator" }),
    });
    expect(viaSdk).toBeInstanceOf(RevokedDeviceError);
    expect(await judge({}, "removed")(viaSdk)).toEqual({ act: "erase", basis: "roster" });
    expect(await judge({}, "member")(new Error("DEVICE_REVOKED"))).toMatchObject({
      act: "withhold",
      gatewayMisbehaving: true,
    });
  });
});
