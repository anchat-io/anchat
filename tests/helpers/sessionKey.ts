/**
 * Session-key gates for specs whose subject is not the gate itself.
 *
 * `heldSessionKey` is a session that runs on this device's own gateway key:
 * every ask answers yes, and each is recorded, so a spec can still see that
 * it was asked, and before what. `refusingSessionKey` answers no, by name.
 *
 * `testSessionKey` is a real P-256 session key from a fixed seed — the TS twin
 * of `oh.NewFakeSessionKey` (serverless/oramahost/sessionbindingtestsupport.go):
 * the same seed gives the same key, `did` and canonical JWK, and it signs
 * deterministically (RFC 6979), so a spec can make and check the proof both
 * keys make of a binding.
 */
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha256";
import type { DeviceSigner } from "@orama-network/orama";

import type {
  SessionBindingAnswer,
  SessionKeyAnswer,
  SessionKeyGate,
  SessionKeyRefusal,
} from "@/infrastructure/auth/sessionKeyGate";
import { deviceSessionMessage } from "@/infrastructure/auth/DeviceSessionBinder";
import { sessionKeyThumbprint } from "@/infrastructure/auth/sessionKeyBinding";

export type GateAsk =
  | { kind: "forNewIdentity" }
  | { kind: "claim"; deviceId: string }
  | { kind: "proveBinding"; deviceId: string };

const b64url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export interface TestSessionKey {
  jwk: string;
  did: string;
  /** base64url r ‖ s over `message` (deterministic). */
  sign(message: Uint8Array): string;
  /** The same signature as ASN.1 DER, base64url: the Android Keystore's spelling. */
  signDer(message: Uint8Array): string;
  /** The key as the SDK's signer: `sign` over the UTF-8 of a string. */
  signer(spelling?: "raw" | "der"): DeviceSigner;
}

/** The key whose scalar is SHA-256 of one `seedByte`, as `oh.NewFakeSessionKey` makes it. */
export function testSessionKey(seedByte: number): TestSessionKey {
  const n = p256.CURVE.n;
  const digest = sha256(new Uint8Array([seedByte]));
  const scalar = (BigInt("0x" + Buffer.from(digest).toString("hex")) % (n - 1n)) + 1n;
  const secret = Buffer.from(scalar.toString(16).padStart(64, "0"), "hex");
  const pub = p256.getPublicKey(secret, false);
  const x = b64url(pub.slice(1, 33));
  const y = b64url(pub.slice(33, 65));
  const jwk = `{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`;
  const sigOf = (message: Uint8Array) =>
    p256.sign(sha256(message), secret, { prehash: false, lowS: false });
  const key: TestSessionKey = {
    jwk,
    did: sessionKeyThumbprint(jwk),
    sign: message => b64url(sigOf(message).toCompactRawBytes()),
    signDer: message => b64url(sigOf(message).toDERRawBytes()),
    signer: (spelling = "raw") => ({
      publicJwk: { kty: "EC", crv: "P-256", x, y },
      sign: async (text: string) => {
        const message = new TextEncoder().encode(text);
        return spelling === "der" ? key.signDer(message) : key.sign(message);
      },
    }),
  };
  return key;
}

/** A proof answer for a held session whose subject is not the proof: the device's signature real, the session key's a stand-in. */
async function heldProof(
  did: string,
  input: { userId: string; deviceId: string },
  signDevice: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<SessionBindingAnswer> {
  const message = deviceSessionMessage(input.userId, input.deviceId, did);
  return {
    ok: true,
    did,
    proof: {
      binding_sig: Buffer.from(await signDevice(message)).toString("base64"),
      session_key_sig: `session-key-sig-of-${did}`,
      session_key_jwk: `session-key-of-${did}`,
    },
  };
}

export function heldSessionKey(did = "did-of-this-install"): SessionKeyGate & { asked: GateAsk[] } {
  const asked: GateAsk[] = [];
  return {
    asked,
    forNewIdentity: async (): Promise<SessionKeyAnswer> => {
      asked.push({ kind: "forNewIdentity" });
      return { ok: true, did };
    },
    claim: async (deviceId: string): Promise<SessionKeyAnswer> => {
      asked.push({ kind: "claim", deviceId });
      return { ok: true, did };
    },
    proveBinding: async (input, signDevice) => {
      asked.push({ kind: "proveBinding", deviceId: input.deviceId });
      return heldProof(did, input, signDevice);
    },
  };
}

export function refusingSessionKey(
  refusal: SessionKeyRefusal,
): SessionKeyGate & { asked: GateAsk[] } {
  const asked: GateAsk[] = [];
  return {
    asked,
    forNewIdentity: async () => {
      asked.push({ kind: "forNewIdentity" });
      return { ok: false, refusal };
    },
    claim: async (deviceId: string) => {
      asked.push({ kind: "claim", deviceId });
      return { ok: false, refusal };
    },
    proveBinding: async input => {
      asked.push({ kind: "proveBinding", deviceId: input.deviceId });
      return { ok: false, refusal };
    },
  };
}
