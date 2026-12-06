/**
 * The signed device roster — the membership authority of protocol,
 * as a CHAIN whose every link is authorized by something the seed does not
 * give.
 *
 * WHY A SECOND SIGNATURE
 *
 * `I_acct` is derived from the seed. For as long as `I_acct` alone made a
 * roster, whoever held the seed — the owner, or anyone who phished it — could
 * sign a roster with a device of their own in it, and every peer would seal to
 * that device. So each link now carries a co-signature: by a device that was
 * active in the PREVIOUS link (an existing device approving the change), or by
 * the recovery key `R` (the owner who has lost every device). `I_acct` then
 * signs the link together with that co-signature.
 *
 * THE EXACT BYTES
 *
 *   B          canonicalRosterBase(link)                         — membership + chain + authorization
 *   cosig      Sign_{I_dev|R}( canonicalBytes([label_auth, B]) )
 *   accountSig Sign_{I_acct}( canonicalBytes([label_account, B, cosig]) )
 *   H(link)    SHA-256( canonicalBytes([B, cosig, accountSig]) )
 *
 * The co-signature sits OUTSIDE the bytes it signs and INSIDE the bytes the
 * account signs, so nothing is circular, and `H` covers both signatures, so a
 * link is exactly one byte string. Signatures are verified strictly
 * (`ed25519Strict`) so that no second encoding of the same signature can make a
 * second link.
 *
 * This module builds and signs links. Deciding whether a link EXTENDS a chain
 * — the rule every verifier applies — is `rosterChain.ts`.
 */

import {
  canonicalBytes,
  canonicalDeviceCredential,
  canonicalRosterBase,
  deviceKeysHash,
  LABEL_ROSTER_ACCOUNT,
  LABEL_ROSTER_AUTH_DEVICE,
  LABEL_ROSTER_AUTH_RECOVERY,
  type DeviceCredentialFields,
  type RosterEntry,
  type RosterLinkFields,
} from "./canonical";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { signWithAccountIdentity, type AccountIdentityKeyPair } from "./accountIdentity";
import { parseStrictTime } from "./strictTime";
import { ed25519SignDetached, sha256 } from "@/data/crypto/core";

/**
 * The value a roster entry carries for a device.
 *
 * A hash of the device's canonical credential, NOT just its id. The roster
 * therefore commits to the device's KEY MATERIAL, not merely to its name: an
 * account cannot be shown a roster listing `device-7` while `device-7`'s
 * credential is quietly swapped underneath, because the hash would no longer
 * match the credential being served. It is also what ties a co-signer's
 * embedded credential to the link that made it active.
 */
export function credentialHash(fields: DeviceCredentialFields): Uint8Array {
  return sha256(canonicalDeviceCredential(fields));
}

/** A roster link, signed. */
export interface SignedRoster extends RosterLinkFields {
  /** The co-signature: `I_dev` of the authorizing device, or `R`. */
  cosig: Uint8Array;
  /** `I_acct` over the base form and the co-signature. */
  accountSig: Uint8Array;
}

/** What the co-signer signs. */
export function cosignedBytes(link: RosterLinkFields): Uint8Array {
  const label =
    link.authorization.kind === "recovery" ? LABEL_ROSTER_AUTH_RECOVERY : LABEL_ROSTER_AUTH_DEVICE;
  return canonicalBytes([label, canonicalRosterBase(link)]);
}

/** What `I_acct` signs. */
export function accountSignedBytes(link: RosterLinkFields, cosig: Uint8Array): Uint8Array {
  return canonicalBytes([LABEL_ROSTER_ACCOUNT, canonicalRosterBase(link), cosig]);
}

/** H(link) — what the next link's `prevRosterHash` must equal. */
export function rosterLinkHash(roster: SignedRoster): Uint8Array {
  return sha256(canonicalBytes([canonicalRosterBase(roster), roster.cosig, roster.accountSig]));
}

/** The previous-link hash of a genesis. */
export const GENESIS_PREV_HASH = new Uint8Array(32);

/**
 * The co-signing key. For `genesis` and `device` it is the Ed25519 secret key
 * of the device named in the authorization; for `recovery` it is `R`.
 */
interface Cosigner {
  /** tweetnacl's 64-byte Ed25519 secret key. */
  secretKey: Uint8Array;
}

/**
 * Assemble and sign one roster link: co-signature first, then the
 * account signature over the base form and the co-signature.
 *
 * Refuses a link it can already see is malformed, because every verifier would
 * refuse it too, and publishing a roster nobody will accept is a silent loss:
 *   - a device both current and revoked;
 *   - a genesis that is not version 1, lists anything but its co-signer, or
 *     links to anything but the zero hash;
 *   - a co-signing key that is not the one the authorization names.
 */
export function signRoster(
  link: RosterLinkFields,
  accountIdentity: AccountIdentityKeyPair,
  cosigner: Cosigner,
): SignedRoster {
  if (!Number.isInteger(link.rosterVersion) || link.rosterVersion < 1) {
    throw new Error("signRoster: rosterVersion must be a positive integer");
  }
  if (link.prevRosterHash.length !== 32 || link.recoveryPub.length !== 32) {
    throw new Error("signRoster: prevRosterHash and recoveryPub must be 32 bytes");
  }
  const revokedIds = new Set(link.revoked.map(r => r.deviceId));
  for (const d of link.devices) {
    if (revokedIds.has(d.deviceId)) {
      throw new Error(`signRoster: device ${d.deviceId} is in both the active and revoked sets`);
    }
  }
  parseStrictTime(link.issuedAt, "issued_at");
  parseStrictTime(link.expiresAt, "expires_at");
  // A roster with no device names no primary (the last device removing
  // itself); every other roster names one it lists.
  if (
    link.devices.length === 0
      ? link.primaryDeviceId !== ""
      : !link.devices.some(d => d.deviceId === link.primaryDeviceId)
  ) {
    throw new Error(`signRoster: the primary "${link.primaryDeviceId}" is not listed`);
  }
  const auth = link.authorization;
  if (link.renewedCredential && auth.kind !== "device") {
    throw new Error("signRoster: only a device-authorized link renews a credential");
  }
  if (auth.kind === "genesis") {
    const onlyDevice = link.devices.length === 1 ? link.devices[0] : null;
    if (
      link.rosterVersion !== 1 ||
      link.revoked.length !== 0 ||
      !onlyDevice ||
      onlyDevice.deviceId !== auth.deviceId ||
      !constantTimeEqual(link.prevRosterHash, GENESIS_PREV_HASH)
    ) {
      throw new Error(
        "signRoster: a genesis is version 1, lists only its co-signer, links to nothing",
      );
    }
  }
  const cosignerPublic = cosigner.secretKey.slice(32);
  if (auth.kind !== "recovery" && !constantTimeEqual(cosignerPublic, auth.credential.ed25519Pub)) {
    throw new Error("signRoster: the co-signing key is not the authorizing device's");
  }
  if (auth.kind === "recovery" && !constantTimeEqual(cosignerPublic, link.recoveryPub)) {
    throw new Error("signRoster: the co-signing key is not the recovery key the roster names");
  }

  const cosig = ed25519SignDetached(cosignedBytes(link), cosigner.secretKey);
  const accountSig = signWithAccountIdentity(accountSignedBytes(link, cosig), accountIdentity);
  return { ...link, cosig, accountSig };
}

/**
 * Is this roster past its refresh window?
 *
 * The protocol requires a stalled roster to be a HARD, SURFACED WARNING rather than a
 * silent accept, because a stall is what revocation suppression looks like
 * from the outside: the gateway simply stops serving newer versions.
 *
 * `nowIso` is passed in rather than read from the device clock. Expiry judged
 * against a clock the holder controls is not expiry — and this project has
 * already shipped one incident where a frozen clock made every timestamp a
 * constant.
 */
export function isRosterStale(roster: SignedRoster, nowIso: string): boolean {
  return Date.parse(nowIso) >= parseStrictTime(roster.expiresAt, "expires_at");
}

/** The entry a roster lists for a credential: its hash, its window's end and its keys. */
export function rosterEntryFor(credential: DeviceCredentialFields): RosterEntry {
  return {
    deviceId: credential.deviceId,
    credHash: credentialHash(credential),
    credExpiresAt: credential.expiresAt,
    keysHash: deviceKeysHash(credential),
  };
}

/** Does this entry describe exactly this credential? */
export function entryDescribes(entry: RosterEntry, credential: DeviceCredentialFields): boolean {
  return (
    entry.deviceId === credential.deviceId &&
    constantTimeEqual(entry.credHash, credentialHash(credential)) &&
    entry.credExpiresAt === credential.expiresAt &&
    constantTimeEqual(entry.keysHash, deviceKeysHash(credential))
  );
}

/**
 * Does this entry name the device that holds exactly these keys?
 *
 * The question a party asks about a credential PRESENTED to it — a first
 * message, a vanish, this device's own slot. A renewal keeps a device's three
 * keys and moves only its window, so the copy presented may be the one before
 * or after the one the roster lists, and both are the same device. What the
 * device may still do is the ROSTER's window (`entryValidAt`), never the
 * presented copy's. Keys that differ are another device under this id.
 */
export function entryHoldsKeys(
  entry: RosterEntry,
  // The three identity keys and the id: a delivery key is no part of what a
  // device IS (it rotates with every renewal), so it is never asked for here.
  credential: Pick<
    DeviceCredentialFields,
    "deviceId" | "suite" | "ed25519Pub" | "x25519Pub" | "mlkemPub"
  >,
): boolean {
  return (
    entry.deviceId === credential.deviceId &&
    constantTimeEqual(entry.keysHash, deviceKeysHash(credential))
  );
}

/** Is a listed device valid at this instant? */
export function entryValidAt(entry: RosterEntry, atMs: number): boolean {
  return parseStrictTime(entry.credExpiresAt, "cred_expires_at") > atMs;
}

/**
 * The devices a sender may seal to at `nowMs`: those the verified
 * roster lists and that have not lapsed by then. A lapsed device — companion
 * or primary — is listed until a link prunes it, and nothing is sealed to it
 * meanwhile. `nowMs` is server time (`ServerClock`), never the raw device clock.
 */
export function liveDevices(roster: Pick<SignedRoster, "devices">, nowMs: number): RosterEntry[] {
  return roster.devices.filter(d => entryValidAt(d, nowMs));
}
