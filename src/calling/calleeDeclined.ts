/**
 * The callee's "no" to a 1:1 call — one place, read by the call handler (how the call ends,
 * how it is logged) and by the overlay (what the caller is told).
 *
 * - `CALL_DECLINED_BY_RECIPIENT`: the callee's "don't accept calls" (`rings_off` on its
 *   mailboxes) or its call block of the caller (the door's `rings = 0`), refused at the
 *   ring's deposit by one opaque name, as on `main`: the caller never learns which.
 */
export const CALLEE_DECLINED_CODES: ReadonlySet<string> = new Set(["CALL_DECLINED_BY_RECIPIENT"]);

export function isCalleeDeclined(code: unknown): boolean {
  return typeof code === "string" && CALLEE_DECLINED_CODES.has(code);
}

/**
 * A 1:1 call that cannot be placed now, refused before anything is sent and shown
 * "Can't call right now": the person handed this account no ring key (`RING_KEY_MISSING`), no
 * door into their mailboxes is open (`AWAITING_DOOR`), the door is no contact's
 * (`RING_NEEDS_CONTACT`), or none of their devices could be rung (`NO_DEVICE_RUNG`).
 */
export const CALL_NOT_PLACEABLE_CODES: ReadonlySet<string> = new Set([
  "RING_KEY_MISSING",
  "AWAITING_DOOR",
  "RING_NEEDS_CONTACT",
  "NO_DEVICE_RUNG",
]);

export function isCallNotPlaceable(code: unknown): boolean {
  return typeof code === "string" && CALL_NOT_PLACEABLE_CODES.has(code);
}
