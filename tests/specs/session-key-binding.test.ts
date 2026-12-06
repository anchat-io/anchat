/**
 * The proof BOTH keys make that a gateway session is an AnChat device's
 * (server migration 0163).
 *
 * The device's Ed25519 key signs whatever bytes it is handed — a binding over
 * any `did` included — so a removed device, or whoever holds its key, could
 * name a healthy phone's session as its own, and the account would end that
 * session and sign the statement the phone erases itself on. The session's own
 * hardware key now signs the same bytes, and its JWK's thumbprint must BE the
 * `did`.
 *
 * The cases are the server's (serverless/oramahost/sessionbinding_test.go,
 * written to tests/vectors/session-binding-proof.json): the client's check must
 * reach the server's verdict on every one, and the proof the client makes must
 * be one the server's check takes. The attacker these specs think like holds a
 * removed device's Ed25519 key and a hardware key of its own — never the
 * victim's — or bends a spelling.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";

import { fromBase64 } from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { deviceSessionMessage } from "@/infrastructure/auth/DeviceSessionBinder";
import {
  canonicalSessionJwk,
  makeSessionBindingProof,
  normalizeSessionKeySignature,
  sessionKeyThumbprint,
  verifySessionKeySignature,
} from "@/infrastructure/auth/sessionKeyBinding";
import { testSessionKey } from "../helpers/sessionKey";

interface Vector {
  name: string;
  user_id: string;
  device_id: string;
  did: string;
  ed25519_pub: string;
  binding_sig: string;
  session_key_sig: string;
  session_key_jwk: string;
  want: "" | "binding_signature_invalid" | "session_key_signature_invalid";
}

const VECTORS = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "session-binding-proof.json"), "utf8"),
) as Vector[];

/** The client's check, in the server's order: the device's signature, then the session key's. */
function clientVerdict(v: Vector): Vector["want"] {
  const message = deviceSessionMessage(v.user_id, v.device_id, v.did);
  const bindingSig = fromBase64(v.binding_sig);
  if (
    bindingSig.length !== 64 ||
    !verifyEd25519Strict(bindingSig, message, fromBase64(v.ed25519_pub))
  ) {
    return "binding_signature_invalid";
  }
  return verifySessionKeySignature(v.session_key_jwk, v.did, message, v.session_key_sig)
    ? ""
    : "session_key_signature_invalid";
}

describe("the server's cases", () => {
  it("are all here, and the first holds", () => {
    expect(VECTORS.length).toBeGreaterThanOrEqual(15);
    expect(VECTORS[0].want).toBe("");
  });

  it.each(VECTORS.map(v => [v.name, v] as const))("%s", (_name, v) => {
    // MUTATION: the thumbprint not compared with the did — a key of the
    // attacker's own "proves" the victim's session.
    // MUTATION: DER or padded spellings taken — one signature, two spellings.
    expect(clientVerdict(v)).toBe(v.want);
  });
});

describe("the key a spec makes is the server's", () => {
  it("derives the same key, did and JWK from the same seed as oh.NewFakeSessionKey", () => {
    // The first vector's session is `oh.NewFakeSessionKey(0x51)`.
    const k = testSessionKey(0x51);
    expect(k.did).toBe(VECTORS[0].did);
    expect(k.jwk).toBe(VECTORS[0].session_key_jwk);
    expect(sessionKeyThumbprint(k.jwk)).toBe(k.did);
  });
});

describe("the proof this device makes", () => {
  const device = nacl.sign.keyPair();
  const signDevice = async (m: Uint8Array) => nacl.sign.detached(m, device.secretKey);
  const session = testSessionKey(0x77);

  it("is both keys over this account, this device and this session, in the one spelling", async () => {
    for (const spelling of ["raw", "der"] as const) {
      const proof = await makeSessionBindingProof(
        { userId: "user-1", deviceId: "ios-own", did: session.did },
        signDevice,
        session.signer(spelling),
      );
      const message = deviceSessionMessage("user-1", "ios-own", session.did);
      expect(verifyEd25519Strict(fromBase64(proof.binding_sig), message, device.publicKey)).toBe(
        true,
      );
      // A Keystore's DER is sent as r ‖ s: the server takes that spelling only.
      // MUTATION: DER passed through — every Android bind refused.
      expect(proof.session_key_sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(proof.session_key_jwk).toBe(session.jwk);
      expect(
        verifySessionKeySignature(
          proof.session_key_jwk,
          session.did,
          message,
          proof.session_key_sig,
        ),
      ).toBe(true);
    }
  });

  it("is never made over a session this install's key is not", async () => {
    const other = testSessionKey(0x78);
    const signed: Uint8Array[] = [];
    // MUTATION: no thumbprint check before signing — the device signs a
    // binding the server refuses, over a did it does not hold.
    await expect(
      makeSessionBindingProof(
        { userId: "user-1", deviceId: "ios-own", did: other.did },
        async m => {
          signed.push(m);
          return signDevice(m);
        },
        session.signer(),
      ),
    ).rejects.toThrow(/not the session's/);
    expect(signed).toEqual([]);
  });

  it("refuses a platform signer that signed other bytes", async () => {
    const lying = {
      ...session.signer(),
      sign: async () => session.sign(new TextEncoder().encode("something else")),
    };
    await expect(
      makeSessionBindingProof(
        { userId: "user-1", deviceId: "ios-own", did: session.did },
        signDevice,
        lying,
      ),
    ).rejects.toThrow(/does not verify/);
  });
});

describe("spellings", () => {
  const session = testSessionKey(0x79);
  const message = new TextEncoder().encode("m");

  it("takes a JWK only as its canonical text", () => {
    const point = JSON.parse(session.jwk) as Record<string, string>;
    expect(canonicalSessionJwk(point)).toBe(session.jwk);
    expect(() => canonicalSessionJwk({ ...point, crv: "P-384" })).toThrow();
    expect(() => canonicalSessionJwk({ ...point, x: point.x + "=" })).toThrow();
    // Another member order hashes to another did: never this session's.
    const reordered = JSON.stringify({ kty: "EC", crv: "P-256", x: point.x, y: point.y });
    expect(verifySessionKeySignature(reordered, session.did, message, session.sign(message))).toBe(
      false,
    );
  });

  it("normalises DER to r ‖ s, and refuses what is no base64url", () => {
    expect(normalizeSessionKeySignature(session.signDer(message))).toBe(session.sign(message));
    expect(normalizeSessionKeySignature(session.sign(message))).toBe(session.sign(message));
    expect(() => normalizeSessionKeySignature("not base64url!")).toThrow();
  });

  it("is a verdict, never a throw, for a key or signature that is no key or signature", () => {
    for (const [jwk, sig] of [
      ["", session.sign(message)],
      ["{}", session.sign(message)],
      [session.jwk, ""],
      [session.jwk, "A".repeat(86)],
      [session.jwk, session.signDer(message)],
    ]) {
      expect(verifySessionKeySignature(jwk, session.did, message, sig)).toBe(false);
    }
  });
});
