/**
 * Whether the conversation has messages older than any this device holds — the
 * one thing a complete local search cannot vouch for.
 *
 * "Searched all of this device's history" and "searched the whole
 * conversation" are two facts, and the screen must never say the second when
 * it only knows the first.
 */

/**
 * - `all-held`: nothing older exists that this device does not hold.
 * - `older-not-held`: the conversation has older messages, and this device
 *   does not hold them.
 * - `not-known`: nobody has established either yet.
 */

import { RANGE_START, type SeqRange } from "@/shared/seqRanges";

export type OlderHistory = "all-held" | "older-not-held" | "not-known";

/**
 * The one place search learns about history it does not hold: the ranges this
 * device holds of the conversation (`message_ranges`), as the open
 * chat last read them (`useMessages`' `heldRanges`).
 *
 * - No range at all yet (nothing read, or nothing held): `not-known`.
 * - ONE range that reaches the start (`from = 0`): `all-held` — every message
 *   from the first one this member may read up to the newest held is here.
 * - Otherwise `older-not-held`: the oldest range does not reach the start, or
 *   ranges with a gap between them leave older messages off this device. A gap
 *   under the newest range is older history too, and "the whole conversation"
 *   would be a claim about it the device cannot make.
 *
 * Pure: the spec drives it directly.
 */
export function olderHistoryOnDevice(held: readonly SeqRange[] | null): OlderHistory {
  if (!held || held.length === 0) return "not-known";
  const oldest = held.reduce((a, b) => (b.from < a.from ? b : a));
  return held.length === 1 && oldest.from === RANGE_START ? "all-held" : "older-not-held";
}
