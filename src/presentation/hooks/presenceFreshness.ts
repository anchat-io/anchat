/**
 * Presence freshness — client-side staleness derivation (Presence Layer 2).
 *
 * A peer is "online" ONLY if their status is ONLINE *and* their last presence
 * heartbeat (`last_seen`) is recent. Keying the green dot on `status === "ONLINE"`
 * alone left a peer lit forever when their device was killed / crashed / lost
 * network — nothing ever sent an OFFLINE event. With a periodic client heartbeat
 * (usePresenceManager) refreshing `last_seen`, this rule self-heals: once the
 * heartbeat stops, `last_seen` ages past STALE_MS and the dot flips offline with
 * NO server event required.
 *
 * Best-effort UI derivation (device-local clock vs the row's `last_seen`, which
 * may carry another device's wall clock). The authoritative correction is the
 * server TTL sweep (Layer 3); this is the instant client-side floor.
 */
import { useEffect, useState } from "react";

// Must be > the client heartbeat interval (HEARTBEAT_MS, 25s) so a single missed
// ping + RPC latency doesn't flap a live peer offline. 70s tolerates ~2 misses.
const PRESENCE_STALE_MS = 70000;

// How often the UI re-evaluates staleness as wall-clock advances. Finer than
// STALE_MS so the flip lands within ~one tick of the threshold.
const PRESENCE_TICK_MS = 20000;

/**
 * True iff the peer is ONLINE and their last heartbeat is within STALE_MS.
 *
 * Ghost Trail is NOT gated here on purpose: a viewer-side check on the peer's
 * `ghost_trail_enabled` flag is unreliable — the flag can be STALE (a user
 * who turned ghost OFF whose flag hasn't propagated would be stuck offline to
 * peers forever). Ghost is enforced at the SOURCE instead: the ghost user
 * suppresses their own ephemeral presence (usePresenceManager clears on
 * incognito), so peers see them offline via status — no dependency on a flag
 * arriving. The status TEXT's "incognito" label still uses the flag in
 * getStatusDisplay (cosmetic, self-heals), but the online DOT is pure
 * presence.
 */
export function isPresenceOnline(
  status: string | null | undefined,
  lastSeen: string | null | undefined,
  nowMs: number,
): boolean {
  if (status !== "ONLINE") return false;
  // ONLINE with no/invalid last_seen → can't prove freshness → treat as offline.
  // Self-heals legacy rows written before heartbeats existed.
  if (!lastSeen) return false;
  const seenMs = Date.parse(lastSeen);
  if (Number.isNaN(seenMs)) return false;
  return nowMs - seenMs < PRESENCE_STALE_MS;
}

/**
 * Nothing is known of this peer's presence: not in the chat now, no status, no
 * last seen. A peer this device stopped hearing (a block, the DM gone) has its presence forgotten, and that is a different fact from
 * "offline" — which says when they were last there.
 */
export function isPresenceUnknown(
  inChat: boolean,
  status: string | null | undefined,
  lastSeen: string | null | undefined,
): boolean {
  return !inChat && status == null && !lastSeen;
}

/** A peer's status as a chat header shows it: three states, never two. */
export function headerPresenceStatus(
  inChat: boolean,
  status: string | null | undefined,
  lastSeen: string | null | undefined,
  nowMs: number,
): "ONLINE" | "OFFLINE" | null {
  if (inChat || isPresenceOnline(status, lastSeen, nowMs)) return "ONLINE";
  return isPresenceUnknown(inChat, status, lastSeen) ? null : "OFFLINE";
}

/**
 * A wall-clock value that updates every `intervalMs`, forcing dependents to
 * re-derive time-based staleness. Returns `Date.now()` snapshots; cheap (one
 * timer per consumer), no DB churn.
 */
export function useNowTick(intervalMs: number = PRESENCE_TICK_MS): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
