/**
 * The one spelling of a time that anything signed may carry.
 *
 * Every time in a roster link and a device credential is ISO-8601 UTC with
 * milliseconds — exactly `YYYY-MM-DDTHH:MM:SS.sssZ`, the form
 * `Date.prototype.toISOString` writes. Anything else is refused.
 *
 * WHY ONE SPELLING
 *
 * Times used to travel as free text and were compared as text. Two spellings of
 * one instant ("…00Z" and "…00.000Z") then compare differently, and a spelling
 * the parser reads one way and a comparison another is a time that means two
 * things. With exactly one spelling, text order IS time order (fixed width, the
 * most significant field first), so the server can compare stored times in SQL
 * and every reader agrees with every other.
 *
 * The Go side is `ParseStrictTime` (oramahost/strictTime.go); the shared roster
 * vectors hold both to the same answers.
 */

const STRICT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Milliseconds since the epoch, or a throw for anything not in the one spelling. */
export function parseStrictTime(value: string, what = "time"): number {
  if (typeof value !== "string" || !STRICT_ISO.test(value)) {
    throw new Error(`strictTime: ${what} is not YYYY-MM-DDTHH:MM:SS.sssZ`);
  }
  const ms = Date.parse(value);
  // The pattern admits "2026-02-30T…"; the round trip refuses it, because
  // `Date.parse` rolls an impossible date over into a real one.
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new Error(`strictTime: ${what} is not a real instant`);
  }
  return ms;
}

export function isStrictTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    parseStrictTime(value);
    return true;
  } catch {
    return false;
  }
}

/** The one spelling of an instant. */
export function formatStrictTime(ms: number): string {
  if (!Number.isFinite(ms)) throw new Error("strictTime: not a finite instant");
  return new Date(ms).toISOString();
}

/**
 * A strict time rounded DOWN to a step of `stepMs`: what a time
 * published to anyone who asks says at most — the day, in production.
 */
export function roundDownToStep(iso: string, stepMs: number): string {
  if (!Number.isInteger(stepMs) || stepMs < 1) {
    throw new Error(`strictTime: ${stepMs} is not a rounding step`);
  }
  const t = parseStrictTime(iso);
  return formatStrictTime(t - (t % stepMs));
}
