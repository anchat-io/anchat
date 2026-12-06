/**
 * The signature check a device revocation's proof needs on a platform with no
 * `crypto.subtle` (React Native).
 *
 * `verifyDeviceRevocation` checks the revoking device's signature over
 * `deviceProofMessage("revoke", …)` with the platform's WebCrypto unless it is
 * handed another verifier. This is that other one, on the curves the gateway's
 * devices use: P-256 (the hardware keys, `modules/anchat-device-key`) and
 * Ed25519. P-256 signatures are accepted as the 64-byte `r‖s` and as ASN.1 DER,
 * as the gateway accepts them. `signature` is base64url, `message` UTF-8.
 */

import type { RevocationSignatureVerifier } from "@orama-network/orama";
import { ed25519VerifyStrict, p256VerifyDer, p256VerifyRaw, sha256 } from "@/data/crypto/core";

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const verifyRevocationSignature: RevocationSignatureVerifier = async (
  publicJwk,
  message,
  signature,
) => {
  let sig: Uint8Array;
  try {
    sig = fromBase64Url(signature);
  } catch {
    return false;
  }
  const data = new TextEncoder().encode(message);
  if (publicJwk.kty === "EC" && publicJwk.crv === "P-256") {
    const x = fromBase64Url(publicJwk.x);
    const y = fromBase64Url(publicJwk.y);
    if (x.length !== 32 || y.length !== 32) return false;
    const key = new Uint8Array(65);
    key[0] = 0x04;
    key.set(x, 1);
    key.set(y, 33);
    // The hash is taken here and the curve told it was: the message is what is
    // signed, SHA-256 of it is what ECDSA signs. A point off the curve or a
    // signature that is not one verifies nothing: `false`, never a throw.
    const hash = sha256(data);
    return sig.length === 64 ? p256VerifyRaw(sig, hash, key) : p256VerifyDer(sig, hash, key);
  }
  if (publicJwk.kty === "OKP" && publicJwk.crv === "Ed25519") {
    if (sig.length !== 64) return false;
    // Strict (RFC 8032, the core's): a signature in a second spelling does not
    // verify. A device's own signature is canonical, so nothing honest is refused.
    let publicKey: Uint8Array;
    try {
      publicKey = fromBase64Url(publicJwk.x);
    } catch {
      // A key that is not base64url verifies nothing.
      return false;
    }
    return ed25519VerifyStrict(sig, data, publicKey);
  }
  return false;
};
