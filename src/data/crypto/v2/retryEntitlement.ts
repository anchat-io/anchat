/**
 * Was a device entitled to a message its sender did not seal to it? Answered by the SENDER's device from the requester account's
 * verified roster chain, never from the server's word that the device existed.
 *
 * The sender sealed the message to the roster it held when it sent — version
 * `V`. A device not in it is entitled to the message only if all of these hold:
 *
 *   - it is listed in the chain: L, the first link listing it, exists;
 *   - L was issued no later than the message was sent — the device existed;
 *   - no link after `V`, up to and including L, was authorized by the recovery
 *     key. A recovery is what a holder of the stolen seed and words would use
 *     to add a device the account's owner never approved; a device reached
 *     only through device-authorized links was approved, link by link, by a
 *     device the sender had already sealed to.
 *
 * A device listed at or before `V` the sender should have addressed; it is
 * entitled all the same (a lapsed listing, a refresh that raced the send).
 */

import type { SignedRoster } from "./roster";
import { parseStrictTime } from "./strictTime";

type ChainEntitlement =
  | { ok: true }
  /** The chain never lists it. */
  | { ok: false; reason: "not-listed" }
  /** It was added after the message was sent. */
  | { ok: false; reason: "listed-after" }
  /** A recovery-authorized link stands between what the sender held and its addition. */
  | { ok: false; reason: "recovery-between" };

export function chainEntitles(v: {
  /** The requester account's chain, verified from its pinned root (`walkChain`). */
  links: readonly SignedRoster[];
  deviceId: string;
  /** The roster version this device held for that account when the message was sent. */
  heldVersion: number;
  sentAtMs: number;
}): ChainEntitlement {
  const ordered = [...v.links].sort((a, b) => a.rosterVersion - b.rosterVersion);
  const added = ordered.find(l => l.devices.some(d => d.deviceId === v.deviceId));
  if (!added) return { ok: false, reason: "not-listed" };
  if (parseStrictTime(added.issuedAt) > v.sentAtMs) return { ok: false, reason: "listed-after" };
  const between = ordered.filter(
    l => l.rosterVersion > v.heldVersion && l.rosterVersion <= added.rosterVersion,
  );
  if (between.some(l => l.authorization.kind === "recovery")) {
    return { ok: false, reason: "recovery-between" };
  }
  return { ok: true };
}
