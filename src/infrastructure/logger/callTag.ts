/**
 * Call ids never reach a log: a line carries this phone's tag for the call instead.
 *
 * The tag is `#` and 10 hex characters, made natively under a key that exists only on this phone
 * while an account is signed in (`logTagOf`, anchat-notify), so every line of one call carries one
 * tag and nothing in a log can be turned back into the call. The same function serves every id
 * that names a call: a call id, a Space id, a group ring's invitation, a ring's deposit id.
 *
 * The structured logger tags a field by its name (`isCallIdFieldName`, in `scrubFields`); a
 * `console` line wraps the id itself (`callTag(id)`).
 */
import { logTagOf } from "anchat-notify";

/** A real tag: "#" and 10 lower-case hex. */
export const CALL_TAG_PATTERN = /^#[0-9a-f]{10}$/;

/** The native side did not answer (a JS bundle on an older native build, a module gone). */
export const CALL_TAG_NO_NATIVE = "#nonative";

/** The tag a call id (or a Space, ring or ring deposit id) is logged as. Never throws, never returns the id. */
export function callTag(id: string): string {
  try {
    return logTagOf(id);
  } catch {
    // A log line must never break the call that writes it; the word says what happened.
    return CALL_TAG_NO_NATIVE;
  }
}

const CALL_ID_SUFFIXES = ["callid", "call_id", "callids", "call_ids", "calluuid", "call_uuid"];
const CALL_ID_NAMES = new Set([
  "spaceid",
  "space_id",
  "ringid",
  "ring_id",
  "ringdepositid",
  "ring_deposit_id",
]);

/** Whether a log field's name says its value names a call. */
export function isCallIdFieldName(key: string): boolean {
  const k = key.toLowerCase();
  if (CALL_ID_NAMES.has(k)) return true;
  for (const suffix of CALL_ID_SUFFIXES) {
    if (k.endsWith(suffix)) return true;
  }
  return false;
}
