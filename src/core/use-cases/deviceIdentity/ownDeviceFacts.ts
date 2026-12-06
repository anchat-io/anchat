/**
 * What this device's own records say right now, for listeners of
 * `OWN_PRIMARY_MOVED` and `OWN_CREDENTIAL_RENEWED`.
 *
 * Those emits carry no payload: one committed inside a sync's coalescing batch
 * reaches its listener as a bare topic (changeEmitter.ts), and a listener that
 * relied on the payload told the phone that had just become primary that
 * "another of your devices" had. The facts are in the
 * records the same transaction wrote, so they are read from there — fresh, as
 * any read observing a write that just landed must be.
 */

import { fromBase64 } from "@/data/crypto/utils/encoding";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";

/** The primary device our recorded head names, or null when there is no head. */
export async function recordedPrimaryDeviceId(
  userId: string,
  deps: { ownRoster: Pick<OwnRosterRepository, "find"> },
): Promise<string | null> {
  const seen = await deps.ownRoster.find(userId, "fresh");
  if (!seen?.roster_blob || !seen.account_sig) return null;
  return parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig).primaryDeviceId;
}

/** When the credential this device presents ends, or null when it holds none. */
export async function presentedCredentialExpiry(
  deviceId: string,
  deps: { ownCredential: Pick<OwnDeviceCredentialRepository, "find"> },
): Promise<string | null> {
  const row = await deps.ownCredential.find(deviceId, "fresh");
  return row ? decodeCredential(fromBase64(row.credential)).expiresAt : null;
}
