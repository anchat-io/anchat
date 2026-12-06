/**
 * The proof that a gateway session is this AnChat device's, made by BOTH keys
 * (server migration 0163) — and the
 * check of it, byte for byte the server's (`oramahost/sessionbinding.go`).
 *
 * WHY TWO. A binding pairs an AnChat device with the gateway session it runs
 * under (`did`: the RFC 7638 thumbprint of the install's P-256 hardware key).
 * The device's Ed25519 key signs `anchat-device-session-v1 ‖ user ‖ device ‖
 * did` (`binding_sig`) — but that key signs whatever bytes it is handed, a
 * binding over ANY `did` included. A removed device, or whoever holds its key,
 * could then name a healthy phone's session as its own; the account would end
 * that session at the gateway and sign the statement a phone with no database
 * erases itself on. The `did`'s own hardware key now signs the same bytes
 * (ES256, `session_key_sig`), its public key carried as the canonical JWK the
 * thumbprint is taken over (`session_key_jwk`): only the install holding the
 * session can make it, and checking that the key IS the `did`'s is a hash.
 *
 * ONE SPELLING. The JWK is exactly the RFC 7638 canonical text; the signature
 * is base64url (no padding) of the 64-byte r ‖ s — a platform that returns DER
 * (Android Keystore, SecKey) is converted here, before it leaves.
 *
 * Made where the device names its session to the server: device.bind, and the
 * three ways in — a join request, a recovery start, a genesis — whose commits
 * write the binding when they admit the device, so no admitted device is ever
 * without one.
 */

import { Buffer } from "buffer";
import type { DeviceSigner } from "@orama-network/orama";
import { p256SignatureDerToRaw, p256VerifyRaw, sha256 } from "@/data/crypto/core";

/** What a device signs to bind its session — byte for byte `oh.DeviceSessionMessage`. */
export function deviceSessionMessage(userId: string, deviceId: string, did: string): Uint8Array {
  return new TextEncoder().encode(`anchat-device-session-v1\n${userId}\n${deviceId}\n${did}`);
}

/** What a request carries to prove its session is its device's. */
export interface SessionBindingProofWire {
  /** The device's Ed25519 signature over the message, standard base64. */
  binding_sig: string;
  /** The session key's ES256 signature over the same bytes: base64url r ‖ s. */
  session_key_sig: string;
  /** The session key's public key, as the canonical JWK its thumbprint is of. */
  session_key_jwk: string;
}

const COORDINATE = /^[A-Za-z0-9_-]{43}$/;

function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Unpadded base64url, decoded; null for text that is not. */
function decodeBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  let bin: string;
  try {
    bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Unpadded base64url of exactly `length` bytes, in its one spelling; null otherwise. */
function strictBase64Url(text: string, length: number): Uint8Array | null {
  const out = decodeBase64Url(text);
  if (!out || out.length !== length || base64Url(out) !== text) return null;
  return out;
}

/** The canonical RFC 7638 JWK of a P-256 public key, from the signer's JWK. */
export function canonicalSessionJwk(jwk: Record<string, string>): string {
  if (
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    !COORDINATE.test(jwk.x) ||
    !COORDINATE.test(jwk.y)
  ) {
    throw new Error("session key: not a P-256 key in its canonical coordinates");
  }
  return `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
}

/** The gateway's id of a device key: base64url of the SHA-256 of its canonical JWK. */
export function sessionKeyThumbprint(canonicalJwk: string): string {
  return base64Url(sha256(new TextEncoder().encode(canonicalJwk)));
}

/** The uncompressed point of a canonical JWK, or null for any other spelling. */
function pointOf(canonicalJwk: string): Uint8Array | null {
  const m =
    /^\{"crv":"P-256","kty":"EC","x":"([A-Za-z0-9_-]{43})","y":"([A-Za-z0-9_-]{43})"\}$/.exec(
      canonicalJwk,
    );
  if (!m) return null;
  const x = strictBase64Url(m[1], 32);
  const y = strictBase64Url(m[2], 32);
  if (!x || !y) return null;
  const point = new Uint8Array(65);
  point[0] = 0x04;
  point.set(x, 1);
  point.set(y, 33);
  return point;
}

/**
 * Does `sig` (base64url r ‖ s) by the key `canonicalJwk` verify over `message`,
 * and is that key's thumbprint `did`? Never throws: a key off the curve, a
 * signature in another spelling or one that is no signature is `false`.
 */
export function verifySessionKeySignature(
  canonicalJwk: string,
  did: string,
  message: Uint8Array,
  sig: string,
): boolean {
  if (!did || sessionKeyThumbprint(canonicalJwk) !== did) return false;
  const point = pointOf(canonicalJwk);
  const raw = strictBase64Url(sig, 64);
  if (!point || !raw) return false;
  return p256VerifyRaw(raw, sha256(message), point);
}

/** A signer's signature as the one spelling the server keeps: base64url r ‖ s. */
export function normalizeSessionKeySignature(signature: string): string {
  const bytes = decodeBase64Url(signature);
  if (!bytes) throw new Error("session key: the signature is not base64url");
  // r ‖ s already (WebCrypto, CryptoKit); otherwise ASN.1 DER (Keystore, SecKey).
  if (bytes.length === 64) return base64Url(bytes);
  return base64Url(p256SignatureDerToRaw(bytes));
}

/**
 * The proof, by this device's Ed25519 key (`signDevice`) and the session's
 * hardware key (`sessionKey`), that the session `did` is the AnChat device
 * `deviceId` of `userId`. Refused before anything is signed when the hardware
 * key is not the `did`'s: a proof over a session this install does not hold
 * would be refused by the server, and is never made.
 */
export async function makeSessionBindingProof(
  input: { userId: string; deviceId: string; did: string },
  signDevice: (message: Uint8Array) => Promise<Uint8Array>,
  sessionKey: DeviceSigner,
): Promise<SessionBindingProofWire> {
  const jwk = canonicalSessionJwk(sessionKey.publicJwk);
  if (sessionKeyThumbprint(jwk) !== input.did) {
    throw new Error("session key: this install's key is not the session's");
  }
  const message = deviceSessionMessage(input.userId, input.deviceId, input.did);
  const bindingSig = await signDevice(message);
  const keySig = normalizeSessionKeySignature(
    await sessionKey.sign(new TextDecoder().decode(message)),
  );
  // Checked here as the server checks it: a platform signer that signed other
  // bytes than these is this app's bug, said before the request leaves.
  if (!verifySessionKeySignature(jwk, input.did, message, keySig)) {
    throw new Error("session key: the hardware key's signature does not verify over the binding");
  }
  return {
    binding_sig: Buffer.from(bindingSig).toString("base64"),
    session_key_sig: keySig,
    session_key_jwk: jwk,
  };
}
