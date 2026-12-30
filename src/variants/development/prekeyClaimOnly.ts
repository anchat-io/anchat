/**
 * The prekey drain's one server read (the development build only), wired by the composition root
 * through `@variant/dev-infra`: the production app's bundle holds none of this.
 */
import {
  DoorKeysAccountMismatchError,
  readableDoorFor,
} from "@/infrastructure/delivery/deliveryPorts";

import type { PrekeyClaimOnly, PrekeyClaimOnlyDeps } from "../devInfraTypes";

/** A `door.keys` claim answer that does not have the shape the server writes. */
export class DoorClaimMalformedError extends Error {
  constructor(what: string) {
    super(`door-claim-malformed: ${what}`);
    this.name = "DoorClaimMalformedError";
  }
}

/**
 * ONE one-time prekey of `pool` claimed from a contact's device through its
 * door, and nothing kept: the development build's prekey drain. The
 * server's claim is `oh.ClaimOneTimePrekey`, the one a sender's `door.keys`
 * claim and the account plane's `prekeys.fetch` share, and it owes the
 * low-water wake in its own commit; a claim nobody follows is the shape the
 * drain tests.
 *
 * The LOWEST layer of the door read, on purpose: the door source and the
 * socket pool, never `readDoorKeys`, whose verifier walks the roster chain and
 * holds what it judged, and whose cache the deposit opener reads. The answer is
 * read for the account it names and the asked device's one fact (claimed,
 * exhausted, not published), and dropped.
 */
export function makeDoorPrekeyClaimOnly(deps: PrekeyClaimOnlyDeps): PrekeyClaimOnly {
  return async (peerUserId, deviceId, pool) => {
    // MUTATION: an intro door read through — the drain would spend intro tokens.
    const door = await readableDoorFor(deps.doors, peerUserId);
    if (!door) return { kind: "no-open-door" };
    const res = (await deps.caller.call(
      door,
      "door.keys",
      { pool, claim_prekeys: true, device_ids: [deviceId] },
      { cls: "background" },
    )) as { user_id?: unknown; devices?: unknown } | null;
    if (res?.user_id !== peerUserId)
      throw new DoorKeysAccountMismatchError(peerUserId, res?.user_id);
    const devices = Array.isArray(res.devices)
      ? (res.devices as Array<Record<string, unknown>>)
      : [];
    const entry = devices.find(d => d?.device_id === deviceId);
    if (!entry) throw new DoorClaimMalformedError("the asked device is not in the answer");
    if (typeof entry.not_published === "string") {
      return { kind: "not-published", detail: entry.not_published };
    }
    // MUTATION: a bundle with no opk read as claimed — an empty pool would be
    // counted as keys spent.
    if (entry.opk_exhausted === true) return { kind: "exhausted" };
    if (entry.opk_exhausted === false && entry.opk && typeof entry.opk === "object") {
      return { kind: "claimed" };
    }
    throw new DoorClaimMalformedError("a claimed device with neither a key nor opk_exhausted");
  };
}
