/**
 * Padmé (Nikitin et al., PETS 2019 §4), the padded length of every sealed file:
 * the same function as `native/crypto-core/src/padme.rs` (the
 * seal) and `serverless/oramahost/padme.go` (the reservation check), read
 * against `tests/vectors/padme.json`. Here for what the app SAYS about sizes
 * (the storage a file takes against a quota); the bytes are padded by the core.
 */

/**
 * The least padded length, 1 KiB: below it Padmé's
 * buckets are a few bytes wide and a small object's size all but names its length.
 */
export const PADME_FLOOR = 1024;

/**
 * The Padmé length of `x`: `PADME_FLOOR` for `x ≤ PADME_FLOOR`; else `E = ⌊log2 x⌋`,
 * `S = ⌊log2 E⌋ + 1`, `z = E − S`, `x` rounded up to a multiple of `2^z` (`x` itself where
 * `z ≤ 0`). Exact for every safe integer: the rounding is done on whole multiples, never with
 * the 32-bit bitwise operators.
 */
export function padme(x: number): number {
  if (!Number.isSafeInteger(x) || x < 0) {
    throw new RangeError(`padme: ${x} is not a length`);
  }
  if (x <= PADME_FLOOR) return PADME_FLOOR;
  // Bit lengths, exact (Math.log2 rounds 2^k − 1 up to k past 2^47).
  const e = x.toString(2).length - 1;
  const s = e.toString(2).length;
  const z = e - s;
  if (z <= 0) return x;
  const unit = 2 ** z;
  return Math.ceil(x / unit) * unit;
}
