/**
 * Whether a session the server says is a removed device's IS that device's —
 * checked before this device ends it at the gateway and signs, with the
 * account key, the statement naming it.
 *
 * WHY. A phone signing in with the seed and no database erases itself on that
 * statement when it names the phone's own gateway device (`did`): it can check
 * the account's signature and its own `did`, and nothing else. So the pairing
 * of a `did` with the removed AnChat device must hold before the statement is
 * signed. The server used to be the only source of it (`device.sessions-owed`
 * answered `{device_id, session_device_id}` from its own record): a hostile
 * server could name a healthy phone's `did` under a removed device's id, and
 * the account would end that phone's session and sign its erasure.
 *
 * WHAT HOLDS NOW. The pairing is accepted only on the removed device's OWN
 * signature over it — the one it made to bind its session
 * (`anchat-device-session-v1 ‖ user ‖ device ‖ did`, `deviceSessionMessage`,
 * kept by device-bind) — verified, RFC 8032 strict, under keys the ACCOUNT'S
 * chain listed for that device id: `keys_hash` of the three keys the server
 * serves must equal the `keys_hash` this device's own verified roster walk
 * recorded for the device in the link before the one that took it off
 * (`roster_revoked_ids.listed_keys_hash`, local migration 0159). A device's
 * keys never change under its id, so the hash names exactly
 * one Ed25519 key, and a renewal — which moves only the window — does not
 * move it. Nothing here comes from the server alone: the keys are the server's
 * copy, checked against the chain; the signature is the device's.
 *
 * AND THE SESSION'S OWN KEY (server migration 0163). The
 * device's Ed25519 key signs whatever bytes it is handed: a binding over ANY
 * `did` — a healthy phone's included — verifies under it. So the binding also
 * carries the `did`'s hardware key's ES256 signature over the same bytes and
 * that key's canonical JWK; the JWK's thumbprint must BE the `did`, and the
 * signature must verify (`verifySessionKeySignature`, the server's check byte
 * for byte). A removed device, or whoever holds its key, cannot make it for a
 * session it does not hold.
 *
 * THE FACTS STAY APART. The server's answer does not prove the pairing
 * (`unproven`: a misbehaving server, or a device that signed a binding it
 * should not have); our own roster does not record the device's removal
 * (`awaiting-roster`: the server is ahead of our walk, or names a device we
 * never had); our roster records it from before the keys were kept
 * (`keys-unrecorded`); our roster lists the device as one that stands, or the
 * session is this install's own (`unproven` too: no server honestly owes
 * either). None of them is "nothing owed", and none ends or signs anything.
 */

import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { MLKEM_PUBLIC_BYTES, X25519_BYTES } from "@/data/crypto/v2/pqxdh";
import { isDeviceId } from "@/data/crypto/v2/rosterWire";
import { deviceSessionMessage } from "./DeviceSessionBinder";
import { verifySessionKeySignature } from "./sessionKeyBinding";
import { isSuiteKnown, SUITE_SCOPE, suiteSpec } from "@/data/crypto/v2/cipherSuite";

/** What this device's own verified roster holds of a device the server says it removed. */
export type RemovalListing =
  /** The recorded head lists it as a device that stands. */
  | { kind: "active" }
  /** No link this device accepted took it off. */
  | { kind: "not-removed" }
  /** Taken off by a link this device accepted before it kept the keys it was listed under (0159). */
  | { kind: "keys-unrecorded" }
  /**
   * Taken off, last listed under these keys. `inHead`: the head's revoked set
   * still lists it; false once "clear revoked entry" took it off that list —
   * the removal is still a fact of the chain, held by the cumulative revoked
   * set, which only grows.
   */
  | { kind: "listed"; keysHash: Uint8Array; inHead: boolean };

/** One session owed an end, as the server served it, its shape checked. */
interface OwedSessionClaim {
  deviceId: string;
  sessionDeviceId: string;
  bindingSig: Uint8Array;
  /** The session's hardware key over the same bytes: base64url r ‖ s. */
  sessionKeySig: string;
  /** That key, as the canonical JWK its thumbprint (the `did`) is of. */
  sessionKeyJwk: string;
  keys: { suite: number; ed25519Pub: Uint8Array; x25519Pub: Uint8Array; mlkemPub: Uint8Array };
}

type OwedSessionVerdict =
  | { proven: true }
  | { proven: false; verdict: "unproven" | "awaiting-roster" | "keys-unrecorded"; reason: string };

/** The gateway's id of a device: the RFC 7638 thumbprint of its key, base64url of a SHA-256. */
const GATEWAY_DEVICE_ID = /^[A-Za-z0-9_-]{43}$/;

/** Standard base64 of exactly `length` bytes, in its one spelling; null otherwise. */
function strictBytes(v: unknown, length: number): Uint8Array | null {
  if (typeof v !== "string" || v === "") return null;
  const bytes = fromBase64(v);
  if (bytes.length !== length || toBase64(bytes) !== v) return null;
  return bytes;
}

/**
 * The claim the server made for one session, or why it is not one. Every
 * field the proof needs must be there: a missing signature or keys is the
 * server not proving the pairing, never a pairing taken on its word.
 */
export function parseOwedSession(
  raw: unknown,
): { ok: true; claim: OwedSessionClaim } | { ok: false; deviceId: string | null; reason: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, deviceId: null, reason: "not a session" };
  }
  const s = raw as Record<string, unknown>;
  if (typeof s.device_id !== "string" || !isDeviceId(s.device_id)) {
    return { ok: false, deviceId: null, reason: "no device id" };
  }
  const deviceId = s.device_id;
  if (typeof s.session_device_id !== "string" || !GATEWAY_DEVICE_ID.test(s.session_device_id)) {
    return { ok: false, deviceId, reason: "no gateway device id" };
  }
  const bindingSig = strictBytes(s.binding_sig, 64);
  if (!bindingSig) return { ok: false, deviceId, reason: "no binding signature" };
  if (typeof s.session_key_sig !== "string" || s.session_key_sig === "") {
    return { ok: false, deviceId, reason: "no session key signature" };
  }
  if (typeof s.session_key_jwk !== "string" || s.session_key_jwk === "") {
    return { ok: false, deviceId, reason: "no session key" };
  }
  const k = s.device_keys;
  if (typeof k !== "object" || k === null || Array.isArray(k)) {
    return { ok: false, deviceId, reason: "no device keys" };
  }
  const wire = k as Record<string, unknown>;
  const ed25519Pub = strictBytes(wire.ed25519_pub, 32);
  const x25519Pub = strictBytes(wire.x25519_pub, X25519_BYTES);
  const mlkemPub = strictBytes(wire.mlkem_pub, MLKEM_PUBLIC_BYTES);
  if (!ed25519Pub || !x25519Pub || !mlkemPub) {
    return { ok: false, deviceId, reason: "device keys malformed" };
  }
  // The suite the server kept beside the keys. Not guessed: a missing or unknown
  // one is the server not proving the pairing (`device keys malformed`), and
  // `deviceKeysHash` below would refuse to hash keys under it.
  if (typeof wire.suite !== "number" || !isSuiteKnown(wire.suite)) {
    return { ok: false, deviceId, reason: "device keys name no cipher suite this build knows" };
  }
  // A session suite is never a credential's: no device has
  // keys under it, so the server named a suite no build signs keys with.
  if (suiteSpec(wire.suite)?.scope !== "every-object") {
    return {
      ok: false,
      deviceId,
      reason: `device keys name the session suite ${wire.suite} [${SUITE_SCOPE}]`,
    };
  }
  return {
    ok: true,
    claim: {
      deviceId,
      sessionDeviceId: s.session_device_id,
      bindingSig,
      sessionKeySig: s.session_key_sig,
      sessionKeyJwk: s.session_key_jwk,
      keys: { suite: wire.suite as number, ed25519Pub, x25519Pub, mlkemPub },
    },
  };
}

/**
 * Does `claim` prove that its session is the removed device's, by what this
 * account's own verified chain holds of that device (`listing`)? `self` is
 * this account and this install's own session (`did`, null with none).
 */
export function proveOwedSession(
  claim: OwedSessionClaim,
  self: { userId: string; sessionDeviceId: string | null },
  listing: RemovalListing,
): OwedSessionVerdict {
  // This install's own session is never a removed device's, whatever a
  // signature says: the device it was bound to before (a hardware key the
  // Keychain kept over a reinstall) is not the one it runs now.
  if (claim.sessionDeviceId === self.sessionDeviceId) {
    return { proven: false, verdict: "unproven", reason: "the session named is this device's own" };
  }
  switch (listing.kind) {
    case "active":
      return {
        proven: false,
        verdict: "unproven",
        reason: "our roster lists the device as one that stands",
      };
    case "not-removed":
      return {
        proven: false,
        verdict: "awaiting-roster",
        reason: "our roster records no removal of the device",
      };
    case "keys-unrecorded":
      return {
        proven: false,
        verdict: "keys-unrecorded",
        reason: "our roster recorded the removal before it kept the keys it was listed under",
      };
    case "listed":
      break;
  }
  // Keys our chain did not list for this id: another device's, or none of ours.
  if (!constantTimeEqual(deviceKeysHash(claim.keys), listing.keysHash)) {
    return {
      proven: false,
      verdict: "unproven",
      reason: "the keys are not the ones our roster listed for the device",
    };
  }
  // The device's own signature over THIS account, THIS device and THIS session,
  // byte for byte the one device-bind verified.
  const message = deviceSessionMessage(self.userId, claim.deviceId, claim.sessionDeviceId);
  if (!verifyEd25519Strict(claim.bindingSig, message, claim.keys.ed25519Pub)) {
    return {
      proven: false,
      verdict: "unproven",
      reason: "the binding signature is not the device's over this session",
    };
  }
  // And the SESSION's own key over the same bytes: its thumbprint is the `did`,
  // so only the install holding the session could have made it. Without it the
  // device's word alone named the session — any session.
  if (
    !verifySessionKeySignature(
      claim.sessionKeyJwk,
      claim.sessionDeviceId,
      message,
      claim.sessionKeySig,
    )
  ) {
    return {
      proven: false,
      verdict: "unproven",
      reason: "the session's own key did not sign this binding",
    };
  }
  return { proven: true };
}

/**
 * The listing from what this device recorded: whether its verified head lists
 * the device as one that stands or as revoked, and what its cumulative revoked
 * set holds of it (`RosterRevokedIdRepository.revokedRecord`).
 */
export function removalListingOf(
  head: { stands: boolean; revoked: boolean },
  record: { listedKeysHash: Uint8Array | null } | null,
): RemovalListing {
  if (head.stands) return { kind: "active" };
  if (!record) return { kind: "not-removed" };
  return record.listedKeysHash
    ? { kind: "listed", keysHash: record.listedKeysHash, inHead: head.revoked }
    : { kind: "keys-unrecorded" };
}
