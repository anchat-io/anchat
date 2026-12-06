/**
 * Transport form of a roster link.
 *
 * The bytes a verifier checks are `canonicalRosterBase` — NOT this JSON. The
 * JSON is packaging: it carries the fields, and the verifier rebuilds the
 * canonical bytes from them. A gateway that re-encodes or reorders the JSON
 * therefore changes nothing a signature covers.
 *
 * The two signatures travel beside the blob, in their own columns
 * (`account_sig`, `cosig`), exactly as the server stores them.
 *
 * `revoked` KEEPS ITS KEY: the server reads `roster_blob.revoked` to answer
 * whether a device was revoked (`DeviceStanding`), without verifying anything.
 */

import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { requireKnownSuite } from "./cipherSuite";
import {
  DELIVERY_KEYS_HASH_BYTES,
  type DeviceCredentialFields,
  type ProfileAtRemoval,
  type RosterAuthorization,
  type RosterLinkFields,
} from "./canonical";
import type { SignedRoster } from "./roster";
import { parseStrictTime } from "./strictTime";

interface WireCredential {
  suite: number;
  user_id: string;
  device_id: string;
  ed25519_pub: string;
  x25519_pub: string;
  mlkem_pub: string;
  /** The delivery-key commitment the credential is signed over: 32 bytes, base64. */
  delivery_keys_hash: string;
  created_at: string;
  expires_at: string;
}

type WireAuthorization =
  | { kind: "genesis" | "device"; device_id: string; credential: WireCredential }
  | { kind: "recovery" };

interface WireRoster {
  format: "v6";
  /** Also the second field of the signed base form: this copy is the signed one. */
  suite: number;
  user_id: string;
  roster_version: number;
  prev_roster_hash: string;
  recovery_pub: string;
  issued_at: string;
  primary_device_id: string;
  authorization: WireAuthorization;
  /** The co-signer's renewed credential, or null when the link renews nothing. */
  renewed_credential: WireCredential | null;
  devices: Array<{
    device_id: string;
    cred_hash: string;
    cred_expires_at: string;
    keys_hash: string;
  }>;
  revoked: Array<{
    device_id: string;
    revoked_at: string;
    profile_at_removal: WireProfileAtRemoval;
  }>;
  expires_at: string;
}

function credentialToWire(c: DeviceCredentialFields): WireCredential {
  return {
    suite: c.suite,
    user_id: c.userId,
    device_id: c.deviceId,
    ed25519_pub: toBase64(c.ed25519Pub),
    x25519_pub: toBase64(c.x25519Pub),
    mlkem_pub: toBase64(c.mlkemPub),
    delivery_keys_hash: toBase64(c.deliveryKeysHash),
    created_at: c.createdAt,
    expires_at: c.expiresAt,
  };
}

/** The blob the server stores opaquely beside `account_sig` and `cosig`. */
export function serializeRosterBlob(link: RosterLinkFields): string {
  const auth = link.authorization;
  const wire: WireRoster = {
    format: "v6",
    suite: link.suite,
    user_id: link.userId,
    roster_version: link.rosterVersion,
    prev_roster_hash: toBase64(link.prevRosterHash),
    recovery_pub: toBase64(link.recoveryPub),
    issued_at: link.issuedAt,
    primary_device_id: link.primaryDeviceId,
    authorization:
      auth.kind === "recovery"
        ? { kind: "recovery" }
        : {
            kind: auth.kind,
            device_id: auth.deviceId,
            credential: credentialToWire(auth.credential),
          },
    renewed_credential: link.renewedCredential ? credentialToWire(link.renewedCredential) : null,
    devices: link.devices.map(d => ({
      device_id: d.deviceId,
      cred_hash: toBase64(d.credHash),
      cred_expires_at: d.credExpiresAt,
      keys_hash: toBase64(d.keysHash),
    })),
    revoked: link.revoked.map(r => ({
      device_id: r.deviceId,
      revoked_at: r.revokedAt,
      profile_at_removal: profileAtRemovalToWire(r.profileAtRemoval),
    })),
    expires_at: link.expiresAt,
  };
  return JSON.stringify(wire);
}

function requireString(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") {
    throw new Error(`parseRosterBlob: ${what} must be a non-empty string`);
  }
  return v;
}

/**
 * A device id: 1–64 of `[A-Za-z0-9-]`, as every honest device mints one
 * (`ios-` + 32 hex). One alphabet in both parsers (Go `jsonDeviceID`): an id
 * free-form JSON decodes differently — a lone surrogate is kept by JS and
 * turned into U+FFFD by Go — would make two readers of one link disagree on
 * which ids are the same.
 */
const DEVICE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Whether `v` is a device id in that one alphabet — for a reader of ids outside a link. */
export function isDeviceId(v: string): boolean {
  return DEVICE_ID.test(v);
}

function requireDeviceId(v: unknown, what: string): string {
  const id = requireString(v, what);
  if (!DEVICE_ID.test(id)) throw new Error(`parseRosterBlob: ${what} is not a device id`);
  return id;
}

/** The primary: a device id, or "" for a roster that lists no device. */
function requireDeviceIdOrEmpty(v: unknown, what: string): string {
  if (typeof v !== "string") throw new Error(`parseRosterBlob: ${what} must be a string`);
  return v === "" ? v : requireDeviceId(v, what);
}

type WireProfileAtRemoval =
  | { state: "verified"; epoch: number; version: number; digest: string }
  | { state: "none" }
  | { state: "unverified" };

function profileAtRemovalToWire(p: ProfileAtRemoval): WireProfileAtRemoval {
  return p.state === "verified"
    ? { state: "verified", epoch: p.epoch, version: p.version, digest: toBase64(p.digest) }
    : { state: p.state };
}

/** A removal's profile commitment, exactly keyed by its state. */
function profileAtRemovalFromWire(v: unknown, what: string): ProfileAtRemoval {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`parseRosterBlob: ${what} must be an object`);
  }
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  if (o.state === "none" || o.state === "unverified") {
    if (keys !== "state") throw new Error(`parseRosterBlob: ${what} has unknown keys`);
    return { state: o.state };
  }
  if (o.state !== "verified" || keys !== "digest,epoch,state,version") {
    throw new Error(`parseRosterBlob: ${what} is not a profile commitment`);
  }
  const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
  if (!positive(o.epoch) || !positive(o.version)) {
    throw new Error(`parseRosterBlob: ${what} epoch and version must be positive integers`);
  }
  return {
    state: "verified",
    epoch: o.epoch as number,
    version: o.version as number,
    digest: requireBytes(o.digest, `${what}.digest`, 32),
  };
}

function requireTime(v: unknown, what: string): string {
  const value = requireString(v, what);
  try {
    parseStrictTime(value, what);
  } catch (err) {
    throw new Error(`parseRosterBlob: ${(err as Error).message}`);
  }
  return value;
}

function requireBytes(v: unknown, what: string, length?: number): Uint8Array {
  const bytes = fromBase64(requireString(v, what));
  if (length !== undefined && bytes.length !== length) {
    throw new Error(`parseRosterBlob: ${what} must be ${length} bytes, got ${bytes.length}`);
  }
  return bytes;
}

function credentialFromWire(w: unknown, what: string): DeviceCredentialFields {
  if (typeof w !== "object" || w === null) throw new Error(`parseRosterBlob: ${what} missing`);
  const c = w as Partial<WireCredential>;
  return {
    suite: requireKnownSuite(c.suite, `${what}.suite`),
    userId: requireString(c.user_id, `${what}.user_id`),
    deviceId: requireDeviceId(c.device_id, `${what}.device_id`),
    ed25519Pub: requireBytes(c.ed25519_pub, `${what}.ed25519_pub`, 32),
    x25519Pub: requireBytes(c.x25519_pub, `${what}.x25519_pub`),
    mlkemPub: requireBytes(c.mlkem_pub, `${what}.mlkem_pub`),
    deliveryKeysHash: requireBytes(
      c.delivery_keys_hash,
      `${what}.delivery_keys_hash`,
      DELIVERY_KEYS_HASH_BYTES,
    ),
    createdAt: requireTime(c.created_at, `${what}.created_at`),
    expiresAt: requireTime(c.expires_at, `${what}.expires_at`),
  };
}

function authorizationFromWire(w: unknown): RosterAuthorization {
  if (typeof w !== "object" || w === null) {
    throw new Error("parseRosterBlob: authorization missing");
  }
  const a = w as { kind?: unknown; device_id?: unknown; credential?: unknown };
  if (a.kind === "recovery") return { kind: "recovery" };
  if (a.kind === "genesis" || a.kind === "device") {
    return {
      kind: a.kind,
      deviceId: requireDeviceId(a.device_id, "authorization.device_id"),
      credential: credentialFromWire(a.credential, "authorization.credential"),
    };
  }
  throw new Error(`parseRosterBlob: unknown authorization kind ${String(a.kind)}`);
}

/**
 * Parse a stored or served link. Throws on anything malformed — including any
 * roster that is not v5, and any time not in the one spelling (`strictTime`):
 * no build reads another form. A link without a suite is
 * `MissingSuiteError`, one under a suite this build does not know is
 * `UnsupportedSuiteError`: each its own fact, neither a malformed blob.
 */
export function parseRosterBlob(
  blob: string,
  accountSigBase64: string,
  /** Nullable only because stored columns are; a missing co-signature is refused. */
  cosigBase64: string | null,
): SignedRoster {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    throw new Error("parseRosterBlob: blob is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error("parseRosterBlob: blob is not an object");
  }
  const w = raw as Partial<WireRoster>;
  if (w.format !== "v6") throw new Error("parseRosterBlob: not a v6 roster");
  if (!Number.isInteger(w.roster_version) || (w.roster_version as number) < 1) {
    throw new Error("parseRosterBlob: roster_version must be a positive integer");
  }
  if (!Array.isArray(w.devices) || !Array.isArray(w.revoked)) {
    throw new Error("parseRosterBlob: devices and revoked must be arrays");
  }

  return {
    suite: requireKnownSuite(w.suite, "roster link"),
    userId: requireString(w.user_id, "user_id"),
    rosterVersion: w.roster_version as number,
    prevRosterHash: requireBytes(w.prev_roster_hash, "prev_roster_hash", 32),
    recoveryPub: requireBytes(w.recovery_pub, "recovery_pub", 32),
    issuedAt: requireTime(w.issued_at, "issued_at"),
    // "" only on a roster that lists no device; the chain rule holds it to that.
    primaryDeviceId: requireDeviceIdOrEmpty(w.primary_device_id, "primary_device_id"),
    authorization: authorizationFromWire(w.authorization),
    renewedCredential:
      w.renewed_credential === null
        ? null
        : credentialFromWire(w.renewed_credential, "renewed_credential"),
    devices: w.devices.map((d, i) => ({
      deviceId: requireDeviceId(d?.device_id, `devices[${i}].device_id`),
      credHash: requireBytes(d?.cred_hash, `devices[${i}].cred_hash`, 32),
      credExpiresAt: requireTime(d?.cred_expires_at, `devices[${i}].cred_expires_at`),
      keysHash: requireBytes(d?.keys_hash, `devices[${i}].keys_hash`, 32),
    })),
    revoked: w.revoked.map((r, i) => ({
      deviceId: requireDeviceId(r?.device_id, `revoked[${i}].device_id`),
      revokedAt: requireTime(r?.revoked_at, `revoked[${i}].revoked_at`),
      profileAtRemoval: profileAtRemovalFromWire(
        r?.profile_at_removal,
        `revoked[${i}].profile_at_removal`,
      ),
    })),
    expiresAt: requireTime(w.expires_at, "expires_at"),
    accountSig: requireBytes(accountSigBase64, "account_sig", 64),
    cosig: requireBytes(cosigBase64, "cosig", 64),
  };
}
