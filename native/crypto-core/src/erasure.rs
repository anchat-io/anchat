//! The erasure code of suite 2.
//!
//! Systematic Reed-Solomon over GF(2¹⁶), field polynomial
//! `x¹⁶ + x¹² + x³ + x + 1`. A chunk is 192 bytes, read as 96 symbols, each a
//! big-endian `u16`. A stream of `k` data chunks `D₀ … D_{k−1}` defines, for each
//! symbol position `s`, the polynomial `P_s` of degree `< k` with `P_s(j) = D_j[s]`;
//! codeword `i` is `P_s(i)` for every `s`, the index `i ∈ [0, 65535]` read as a
//! field element (its bits are the coefficients). Codewords `0 … k−1` are the data
//! itself; ANY `k` codewords with distinct indices decode the stream, in any order
//! (Lagrange interpolation at `0 … k−1`). A `k = 1` stream is a repetition.
//!
//! The streams of suite 2 have 7 (`KEY`), 5 (`C1`) and 1 (`C2`) data chunks, so `k`
//! is held to `1 ..= RS_MAX_DATA_CHUNKS`. What travels in a codeword is a public key
//! or a ciphertext, never a secret, so the arithmetic is not made constant-time.
//! The indices a sender uses, their wrap at 65 536, and which codewords a receiver
//! keeps are the braid's, not this code's.
//!
//! Read against `tests/vectors/suite2-erasure.json` (V1), written by an independent
//! implementation (`tests/scripts/suite2-vectors.mjs`).

use crate::error::CoreError;

/// The bytes of one chunk and of one codeword.
pub const RS_CHUNK_BYTES: usize = 192;
/// The data chunks of the largest stream (`KEY`).
pub const RS_MAX_DATA_CHUNKS: u32 = 7;

const SYMBOLS: usize = RS_CHUNK_BYTES / 2;
/// `x¹⁶ + x¹² + x³ + x + 1`.
const FIELD_POLYNOMIAL: u32 = 0x1_100B;

/// One codeword of a stream: its index and its 192 bytes.
#[derive(uniffi::Record, Clone)]
pub struct RsCodeword {
    pub index: u16,
    pub chunk: Vec<u8>,
}

/// Multiplication in GF(2¹⁶): carry-less product, reduced by the field polynomial.
pub(crate) fn gf_mul(a: u16, b: u16) -> u16 {
    let mut product: u32 = 0;
    let a = a as u32;
    for bit in 0..16 {
        if (b >> bit) & 1 == 1 {
            product ^= a << bit;
        }
    }
    for bit in (16..32).rev() {
        if (product >> bit) & 1 == 1 {
            product ^= FIELD_POLYNOMIAL << (bit - 16);
        }
    }
    product as u16
}

/// `a^e` by square-and-multiply.
fn gf_pow(a: u16, mut e: u32) -> u16 {
    let mut base = a;
    let mut out: u16 = 1;
    while e > 0 {
        if e & 1 == 1 {
            out = gf_mul(out, base);
        }
        base = gf_mul(base, base);
        e >>= 1;
    }
    out
}

/// The inverse of a non-zero element: `a^(2¹⁶ − 2)` (the multiplicative group has
/// order 2¹⁶ − 1). Only ever called on a difference of two distinct indices.
pub(crate) fn gf_inv(a: u16) -> u16 {
    debug_assert!(a != 0, "zero has no inverse");
    gf_pow(a, (1 << 16) - 2)
}

/// The Lagrange coefficients `c_t = Π_{u≠t} (x − x_u) / (x_t − x_u)` of the points
/// `xs`, so that `P(x) = Σ c_t · P(x_t)`. Subtraction is XOR in characteristic 2.
fn lagrange_coefficients(xs: &[u16], x: u16) -> Vec<u16> {
    (0..xs.len())
        .map(|t| {
            let (mut num, mut den) = (1u16, 1u16);
            for (u, &xu) in xs.iter().enumerate() {
                if u != t {
                    num = gf_mul(num, x ^ xu);
                    den = gf_mul(den, xs[t] ^ xu);
                }
            }
            gf_mul(num, gf_inv(den))
        })
        .collect()
}

fn symbol(chunk: &[u8], s: usize) -> u16 {
    u16::from_be_bytes([chunk[2 * s], chunk[2 * s + 1]])
}

/// `Σ c_t · y_t`, symbol by symbol, into one chunk.
fn combine(coefficients: &[u16], chunks: &[&[u8]]) -> Vec<u8> {
    let mut out = vec![0u8; RS_CHUNK_BYTES];
    for s in 0..SYMBOLS {
        let mut acc = 0u16;
        for (c, y) in coefficients.iter().zip(chunks) {
            acc ^= gf_mul(*c, symbol(y, s));
        }
        out[2 * s..2 * s + 2].copy_from_slice(&acc.to_be_bytes());
    }
    out
}

fn require_k(k: u32) -> Result<usize, CoreError> {
    if !(1..=RS_MAX_DATA_CHUNKS).contains(&k) {
        return Err(CoreError::InvalidInput {
            reason: format!("a stream has 1 to {RS_MAX_DATA_CHUNKS} data chunks, got {k}"),
        });
    }
    Ok(k as usize)
}

/// Codeword `index` of the stream whose data is `data` (`k × 192` bytes, `k` in
/// `1 ..= 7`). For `index < k` it is the data chunk itself.
#[uniffi::export]
pub fn rs_encode(data: Vec<u8>, index: u16) -> Result<Vec<u8>, CoreError> {
    if data.is_empty() || data.len() % RS_CHUNK_BYTES != 0 {
        return Err(CoreError::InvalidInput {
            reason: format!(
                "a stream is a whole number of {RS_CHUNK_BYTES}-byte chunks, got {} bytes",
                data.len()
            ),
        });
    }
    let k = require_k((data.len() / RS_CHUNK_BYTES) as u32)?;
    let xs: Vec<u16> = (0..k as u16).collect();
    let chunks: Vec<&[u8]> = data.chunks(RS_CHUNK_BYTES).collect();
    Ok(combine(&lagrange_coefficients(&xs, index), &chunks))
}

/// The `k × 192` data bytes of a stream, from exactly `k` codewords with distinct
/// indices, in any order. Fewer, more, a repeated index, or a chunk that is not 192
/// bytes is refused: which codewords to keep is the caller's.
#[uniffi::export]
pub fn rs_decode(k: u32, codewords: Vec<RsCodeword>) -> Result<Vec<u8>, CoreError> {
    let k = require_k(k)?;
    if codewords.len() != k {
        return Err(CoreError::InvalidInput {
            reason: format!(
                "a stream of {k} data chunks decodes from {k} codewords, got {}",
                codewords.len()
            ),
        });
    }
    for (n, c) in codewords.iter().enumerate() {
        crate::error::len_exact("codeword", &c.chunk, RS_CHUNK_BYTES)?;
        if codewords[..n].iter().any(|d| d.index == c.index) {
            return Err(CoreError::InvalidInput {
                reason: format!("codeword index {} given twice", c.index),
            });
        }
    }
    let xs: Vec<u16> = codewords.iter().map(|c| c.index).collect();
    let ys: Vec<&[u8]> = codewords.iter().map(|c| c.chunk.as_slice()).collect();
    let mut data = Vec::with_capacity(k * RS_CHUNK_BYTES);
    for j in 0..k as u16 {
        data.extend_from_slice(&combine(&lagrange_coefficients(&xs, j), &ys));
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The field polynomial is irreducible: every non-zero element has an inverse,
    /// so GF(2¹⁶) is a field and Lagrange interpolation is defined.
    /// MUTATION: a reducible polynomial (e.g. 0x1_100A) — zero divisors, and some
    /// k-subsets would not decode.
    #[test]
    fn every_non_zero_element_is_invertible() {
        for a in 1..=u16::MAX {
            assert_eq!(gf_mul(a, gf_inv(a)), 1, "{a}");
        }
    }

    #[test]
    fn multiplication_is_the_field_polynomials() {
        // x^15 · x = x^16 = x^12 + x^3 + x + 1.
        assert_eq!(gf_mul(0x8000, 0x0002), 0x100B);
        assert_eq!(gf_mul(1, 0xBEEF), 0xBEEF);
        assert_eq!(gf_mul(0, 0xBEEF), 0);
        assert_eq!(gf_mul(0x1234, 0xABCD), gf_mul(0xABCD, 0x1234));
    }

    fn stream(k: usize) -> Vec<u8> {
        (0..k * RS_CHUNK_BYTES)
            .map(|i| (i * 31 + 7) as u8)
            .collect()
    }

    #[test]
    fn is_systematic_and_any_k_distinct_codewords_decode() {
        for k in [1usize, 5, 7] {
            let data = stream(k);
            for i in 0..k {
                assert_eq!(
                    rs_encode(data.clone(), i as u16).unwrap(),
                    data[i * 192..(i + 1) * 192]
                );
            }
            let picks: Vec<u16> = vec![65535, 3, 1000, 9, 0, 42, 7][..k].to_vec();
            let words: Vec<RsCodeword> = picks
                .iter()
                .map(|&i| RsCodeword {
                    index: i,
                    chunk: rs_encode(data.clone(), i).unwrap(),
                })
                .collect();
            assert_eq!(rs_decode(k as u32, words).unwrap(), data, "k = {k}");
        }
    }

    #[test]
    fn refuses_what_does_not_decode() {
        let data = stream(5);
        let word = |i: u16| RsCodeword {
            index: i,
            chunk: rs_encode(data.clone(), i).unwrap(),
        };
        // MUTATION: a repeated index accepted — the interpolation divides by zero.
        assert!(rs_decode(5, vec![word(1), word(1), word(2), word(3), word(4)]).is_err());
        assert!(rs_decode(5, vec![word(1), word(2), word(3), word(4)]).is_err());
        assert!(rs_decode(5, (0..6).map(word).collect()).is_err());
        assert!(rs_decode(0, vec![]).is_err());
        assert!(rs_decode(8, (0..8).map(word).collect()).is_err());
        let mut short = word(9);
        short.chunk.pop();
        assert!(rs_decode(5, vec![word(1), word(2), word(3), word(4), short]).is_err());
        assert!(rs_encode(vec![0; 191], 0).is_err());
        assert!(rs_encode(vec![0; 8 * 192], 0).is_err());
        assert!(rs_encode(vec![], 0).is_err());
    }
}
