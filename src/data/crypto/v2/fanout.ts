/**
 * The calls a fan-out is made of.
 *
 * A group is members x devices and unlimited on the paid tiers, so no write of
 * many envelopes may assume it fits ONE call. Each such call has a bound the
 * functions refuse above, DERIVED from the body the database takes and the
 * largest envelope (`scripts/wire-sizes-codegen.mjs` writes it for the
 * functions and for this side from one file, `wireSizes.json`); a writer splits
 * what it has into calls of at most that many, and every call is the same
 * idempotent act, so a retry of one, or of all, stores nothing twice.
 *
 * Which writer: `archivekey.distribute` (a hand-over row sends what fits and
 * queues the rest as a row of its own; the direct answer to a want uploads in
 * calls). A private group's sender keys are deposits, bounded by the group's own
 * job count (`config/deliveryTiming.ts`), not by a call.
 */
export { ARCHIVE_DISTRIBUTE_MAX_ENTRIES } from "./wireSizes.gen";

/** `items` in consecutive runs of at most `bound`; empty in, empty out. */
export function inCallsOf<T>(items: readonly T[], bound: number): T[][] {
  if (!Number.isInteger(bound) || bound < 1) {
    throw new Error(`inCallsOf: a call holds at least one entry, not ${bound}`);
  }
  const calls: T[][] = [];
  for (let at = 0; at < items.length; at += bound) calls.push(items.slice(at, at + bound));
  return calls;
}
