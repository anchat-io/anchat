//! Padmé (Nikitin et al., "Reducing Metadata Leakage from Encrypted Files and
//! Communication with PURBs", PETS 2019): the padded length of every sealed
//! file. A length `x` is rounded up so that only its top
//! `⌊log2 ⌊log2 x⌋⌋ + 1` bits are free; the rest are zero. The overhead is at
//! most ~12 % and falls as files grow, while a stored object's size says only
//! which of O(log log x) buckets its content falls in.
//!
//! One function in three languages, read against `tests/vectors/padme.json`:
//! this one (the seal), `serverless/oramahost/padme.go` (the reservation check)
//! and `src/data/crypto/v2/padme.ts` (the quota display).

/// The least padded length, 1 KiB:
/// below it Padmé's buckets are a few bytes wide and a small object's size all
/// but names its length, so every length up to it pads to it.
pub const PADME_FLOOR: u64 = 1024;

/// The Padmé length of `x`: `PADME_FLOOR` for `x ≤ PADME_FLOOR`; else
/// `E = ⌊log2 x⌋`, `S = ⌊log2 E⌋ + 1`, `z = E − S`,
/// `(x + 2^z − 1) & !(2^z − 1)`; `x` itself where `z ≤ 0`.
/// Idempotent, so a reader can ask whether a length is one Padmé writes
/// (`PADME_FLOOR` is a power of two, its own Padmé length).
///
/// `x` is a file's length plus 8; below 2^63 the sum cannot overflow (`2^z ≤ x`).
pub fn padme(x: u64) -> u64 {
    if x <= PADME_FLOOR {
        return PADME_FLOOR;
    }
    let e = 63 - x.leading_zeros(); // ⌊log2 x⌋, ≥ 1
    let s = 32 - e.leading_zeros(); // ⌊log2 e⌋ + 1
    if e <= s {
        return x;
    }
    let mask = (1u64 << (e - s)) - 1;
    (x + mask) & !mask
}

#[cfg(test)]
mod tests {
    use super::{padme, PADME_FLOOR};

    #[test]
    fn every_length_up_to_the_floor_pads_to_it() {
        for x in 0..=PADME_FLOOR {
            assert_eq!(padme(x), PADME_FLOOR, "{x}");
        }
        assert_eq!(padme(PADME_FLOOR + 1), PADME_FLOOR + 64);
    }

    #[test]
    fn padme_is_idempotent_and_never_shrinks_up_to_2_pow_20() {
        for x in 0..=(1u64 << 20) {
            let p = padme(x);
            assert!(p >= x, "{x}");
            assert_eq!(padme(p), p, "{x}");
        }
    }

    #[test]
    fn a_padded_length_above_a_chunk_is_a_multiple_of_2048() {
        // The format's last-chunk rule (stream.rs): P ≥ 65536 has z ≥ 11.
        for x in [65_536u64, 65_537, 100_008, 1 << 24, (1 << 33) + 5] {
            assert_eq!(padme(x) % 2048, 0, "{x}");
        }
    }
}
