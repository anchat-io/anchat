/**
 * When one address is made to look like another.
 *
 * Address poisoning: after you send to 0x6a35…fb23, a bot puts a transfer in
 * your history from or to an address that starts and ends the same — 0x6a35…fb23
 * again to the eye, a different address underneath — hoping the next send is
 * copied from the history. Wallets show an address by its first and last
 * characters, so that is exactly what the attacker matches.
 *
 * Two addresses LOOK ALIKE when they are different addresses with the same
 * chain prefix and the same first four and last four characters after it:
 *
 * - EVM: the prefix is `0x`; the address compares in any case (one address, two
 *   spellings).
 * - Solana: base58 has no prefix. The address itself compares exactly (its
 *   letters are distinct digits), but the EDGES compare in any case: an eye
 *   skimming `9xQe…VFin` does not tell it from `9xqe…vfin`.
 * - Bitcoin: bech32 `bc1q…` / `bc1p…` has the prefix `bc1` and
 *   its witness version (the four characters every such address shares), and
 *   compares in any case (bech32 is one case); a legacy base58 address has its
 *   version character (`1`, `3`) as the prefix, compares exactly, its edges in
 *   any case as Solana's.
 *
 * Four AND four: a random address shares one 4-character edge with a given one
 * once in 65 536 (hex), both once in 4·10⁹; poisoners grind both, because a
 * wallet shows both. Loosening it to one edge would warn on honest sends every
 * few hundred known addresses, and a warning that cries wolf is skipped.
 *
 * Something that is not an address of the kind (a swap's venue name, an empty
 * counterparty, a Bitcoin script) never looks like one.
 *
 * Pure — no React, no I/O — tested in tests/specs/address-lookalike.test.ts.
 */

export type AddressKind = "evm" | "solana" | "bitcoin";

const EDGE = 4;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** bech32/bech32m, one case (checked lowercased): `bc1` + version + data. */
const BTC_SEGWIT = /^bc1[02-9ac-hj-np-z]{8,87}$/;
const BTC_LEGACY = /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/;

interface Edges {
  /** The address in the form it is compared in (what "the same address" means). */
  canonical: string;
  prefix: string;
  head: string;
  tail: string;
}

function edges(canonical: string, prefixLength: number): Edges {
  const body = canonical.slice(prefixLength).toLowerCase();
  return {
    canonical,
    prefix: canonical.slice(0, prefixLength).toLowerCase(),
    head: body.slice(0, EDGE),
    tail: body.slice(-EDGE),
  };
}

function edgesOf(kind: AddressKind, address: string): Edges | null {
  if (kind === "evm") {
    return EVM_ADDRESS.test(address) ? edges(address.toLowerCase(), 2) : null;
  }
  if (kind === "solana") {
    return SOLANA_ADDRESS.test(address) ? edges(address, 0) : null;
  }
  const lower = address.toLowerCase();
  // bech32 is all one case: an address in mixed case is not one.
  if (BTC_SEGWIT.test(lower) && (address === lower || address === address.toUpperCase())) {
    return edges(lower, 4);
  }
  return BTC_LEGACY.test(address) ? edges(address, 1) : null;
}

/**
 * The address as a set of addresses holds it: the form in which two spellings
 * of one address are equal (EVM and bech32 lowercased, base58 as it is). Null
 * when it is not an address of the kind.
 */
export function canonicalAddress(kind: AddressKind, address: string): string | null {
  return edgesOf(kind, address)?.canonical ?? null;
}

/** True when `a` and `b` are two different addresses that share prefix and both edges. */
export function isLookalike(kind: AddressKind, a: string, b: string): boolean {
  const x = edgesOf(kind, a);
  const y = edgesOf(kind, b);
  if (!x || !y) return false;
  return (
    x.canonical !== y.canonical && x.prefix === y.prefix && x.head === y.head && x.tail === y.tail
  );
}

/**
 * The first address of `known` that `candidate` looks like (as it was given in
 * `known`), or null when it looks like none. A candidate that IS one of them is
 * not a lookalike of it.
 */
export function findLookalike(
  kind: AddressKind,
  candidate: string,
  known: Iterable<string>,
): string | null {
  for (const address of known) {
    if (isLookalike(kind, candidate, address)) return address;
  }
  return null;
}
