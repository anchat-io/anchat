//! Incremental ML-KEM-768: the
//! encapsulation of suite 2's braid, split as the ML-KEM Braid splits it.
//!
//! FIPS 203's `ek = t̂ ∥ ρ` (1152 + 32 bytes) is sent as a 64-byte HEADER,
//! `ρ ∥ H(ek)` (H = SHA3-256), and the 1152-byte VECTOR `t̂`. Its ciphertext is
//! `c1 ∥ c2` (960 + 128 bytes):
//!
//! - `mlkem768_encapsulate1(header)` draws `m` (the gated CSPRNG) and gives
//!   `m` and `c1`: `(K, r) = G(m ∥ H(ek))` needs only `m` and `H(ek)`, and `u` only
//!   `Â` (from `ρ`) and `r`, so `c1` leaves before the whole key has arrived. `K`
//!   is NOT handed out here: `K` leaves only with `c2`, after the whole
//!   key is checked. `m` does leave, and `m` is as secret as `K` (`K` is the first
//!   half of `G(m ∥ H(ek))` and `H(ek)` is public): it is the state kept in
//!   `E(e)`'s session until `c2` is made;
//! - `mlkem768_encapsulate2(header, vector, m, c1)` checks the whole key, in this
//!   order: `H(t̂ ∥ ρ) = H(ek)` (`PqEkMismatch`), FIPS 203's encapsulation-key check
//!   (`PqEkInvalid`); then that `c1` is the one this header and `m` make
//!   (`PqC1Mismatch`: a `c2` is never made for another exchange than the
//!   `c1` already sent); and only then gives `c2` and `K`.
//!
//! The two halves are exactly `ML-KEM.Encaps_internal(ek, m)`: the same `K`, and
//! `c1 ∥ c2` the same 1088-byte ciphertext, which the key owner decapsulates with
//! `mlkem768_decapsulate_parts(c1, c2, seed)` from its 64-byte seed. Pinned by
//! `tests/vectors/suite2-mlkem-incremental.json` (V2), fixed against
//! `@noble/post-quantum`'s deterministic `encapsulate(ek, m)`.
//!
//! `m` crosses the boundary once, out of `encapsulate1`: the encapsulator keeps it
//! until `c2` is made and hands it back, so the libcrux state is recomputed
//! here and never leaves. An all-zero `m` is refused wherever one comes in.
//! `mlkem768_encapsulate1_derand` takes `m` for the known-answer vectors only.
//!
//! WIPING. Every seed, `m`, expanded decapsulation key,
//! encapsulation state and `K` this crate holds is a `Zeroizing` buffer, built first
//! and filled in place (`copy_from_slice`, `rng::fill`), so no secret array is
//! returned by value into it. What is NOT wiped, stated as known limits beside C10:
//! - uniffi's own buffers: it lifts a `Vec<u8>` argument out of its `RustBuffer`
//!   into a new `Vec` and frees the buffer's copy unwiped before this code runs (we
//!   wipe the `Vec` we are handed), and it lowers a result into a growing `Vec` and a
//!   `RustBuffer` the C++ glue frees after copying into a JS `ArrayBuffer`. `m` is
//!   the LAST field of `MlKemFirstHalf` (after the 960 bytes of `c1`) and `K` the last
//!   of `MlKemSecondHalf`, so each is written once, into a buffer that no longer
//!   grows: one unwiped copy each, then the JS heap, which no code can wipe;
//! - libcrux-ml-kem, which implements no `Zeroize` or `Drop`: the copies it makes
//!   inside (the seed and `m` passed by value, `G`'s output, the unserialised state,
//!   the private-key struct it builds for decapsulation).
//!
//! Crate: `libcrux-ml-kem`'s incremental API (feature `incremental`), the one
//! SPQR deployments run; `H` is `libcrux-sha3`, the SHA-3 libcrux-ml-kem itself uses.
//! Its authors call the API experimental and non-standard, and its wrapper and
//! state serialisation carry no hax proofs: libcrux's formal-verification claim
//! covers the arithmetic underneath (`encrypt_c1`, `encrypt_c2`, the same functions
//! its standard `encrypt` runs), not this wrapper. V2 and the exact pin are what
//! hold it.

use libcrux_ml_kem::mlkem768::{self, incremental, MlKem768PublicKey};
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};
use crate::mlkem::{
    MLKEM768_CIPHERTEXT_BYTES, MLKEM768_PUBLIC_KEY_BYTES, MLKEM768_SHARED_SECRET_BYTES,
};
use crate::rng;

/// `ρ ∥ H(ek)`: the braid's header of an encapsulation key.
pub const MLKEM768_KEY_HEADER_BYTES: usize = 64;
/// `t̂`: the vector of an encapsulation key.
pub const MLKEM768_KEY_VECTOR_BYTES: usize = 1152;
/// `c1 = ByteEncode₁₀(Compress₁₀(u))`.
pub const MLKEM768_C1_BYTES: usize = 960;
/// `c2 = ByteEncode₄(Compress₄(v))`.
pub const MLKEM768_C2_BYTES: usize = 128;
const ENCAPS_RANDOMNESS_BYTES: usize = 32;
const RHO_BYTES: usize = 32;
/// FIPS 203's expanded decapsulation key: `dk_pke (1152) ∥ ek (1184) ∥ H(ek) (32) ∥ z (32)`.
const DK_BYTES: usize = 2400;
const DK_PKE_BYTES: usize = 1152;

/// An encapsulation key, split for the braid.
#[derive(uniffi::Record)]
pub struct MlKemSplitKey {
    /// `ρ ∥ H(ek)`, 64 bytes.
    pub header: Vec<u8>,
    /// `t̂`, 1152 bytes.
    pub vector: Vec<u8>,
}

/// The first half of an encapsulation, as the encapsulator holds it until `c2`.
#[derive(uniffi::Record)]
pub struct MlKemFirstHalf {
    /// 960 bytes. First, so `m` is written once into a buffer that no longer grows.
    pub c1: Vec<u8>,
    /// The 32 bytes the core drew; kept by the caller until `c2` is made, then erased.
    pub m: Vec<u8>,
}

/// The second half: `c2`, and `K`, given only after the whole key was checked.
#[derive(uniffi::Record)]
pub struct MlKemSecondHalf {
    /// 128 bytes.
    pub c2: Vec<u8>,
    /// `K`, 32 bytes.
    pub shared_secret: Vec<u8>,
}

/// The expanded decapsulation key of a seed (FIPS 203 `KeyGen_internal(d, z)`),
/// written by libcrux into a buffer this crate owns and wipes.
fn expanded_key(seed: &[u8; 64]) -> Zeroizing<[u8; DK_BYTES]> {
    let mut dk = Zeroizing::new([0u8; DK_BYTES]);
    incremental::generate_key_pair_compressed(*seed, &mut dk);
    dk
}

/// `N` secret bytes from an argument, into a wiped buffer filled in place.
fn secret<const N: usize>(what: &str, bytes: Vec<u8>) -> Result<Zeroizing<[u8; N]>, CoreError> {
    let bytes = Zeroizing::new(bytes);
    crate::error::len_exact(what, &bytes, N)?;
    let mut out = Zeroizing::new([0u8; N]);
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn seed_of(seed: Vec<u8>) -> Result<Zeroizing<[u8; 64]>, CoreError> {
    secret::<64>("ml-kem seed", seed)
}

/// `m` from an argument: 32 bytes, never all zero (a zero-filled or
/// defaulted `m` would make `K` computable from `H(ek)` alone).
fn m_of(m: Vec<u8>) -> Result<Zeroizing<[u8; ENCAPS_RANDOMNESS_BYTES]>, CoreError> {
    let m = secret::<ENCAPS_RANDOMNESS_BYTES>("ml-kem randomness", m)?;
    if m.iter().all(|b| *b == 0) {
        return Err(CoreError::InvalidInput {
            reason: "an all-zero ml-kem m".into(),
        });
    }
    Ok(m)
}

/// The key owner's encapsulation key from its 64-byte seed, split for the braid.
/// Only public bytes leave; the expanded key it is read from is wiped.
#[uniffi::export]
pub fn mlkem768_split_key_from_seed(seed: Vec<u8>) -> Result<MlKemSplitKey, CoreError> {
    let seed = seed_of(seed)?;
    let dk = expanded_key(&seed);
    let ek = &dk[DK_PKE_BYTES..DK_PKE_BYTES + MLKEM768_PUBLIC_KEY_BYTES];
    let ek_hash = &dk[DK_PKE_BYTES + MLKEM768_PUBLIC_KEY_BYTES..DK_BYTES - 32];
    let (t_hat, rho) = ek.split_at(MLKEM768_KEY_VECTOR_BYTES);
    Ok(MlKemSplitKey {
        header: [rho, ek_hash].concat(),
        vector: t_hat.to_vec(),
    })
}

/// `c1` and `K` for `(header, m)`, both from libcrux's encapsulation state, which
/// is wiped with `K` when they drop.
fn first_half(
    header: &[u8; MLKEM768_KEY_HEADER_BYTES],
    m: &[u8; ENCAPS_RANDOMNESS_BYTES],
) -> Result<
    (
        incremental::Ciphertext1,
        Zeroizing<[u8; incremental::encaps_state_len()]>,
        Zeroizing<[u8; MLKEM768_SHARED_SECRET_BYTES]>,
    ),
    CoreError,
> {
    let mut state = Zeroizing::new([0u8; incremental::encaps_state_len()]);
    let mut shared = Zeroizing::new([0u8; MLKEM768_SHARED_SECRET_BYTES]);
    let c1 = incremental::encapsulate1(header, *m, &mut *state, &mut *shared).map_err(|e| {
        CoreError::Internal {
            reason: format!("ml-kem encapsulate1 refused fixed-size buffers: {e:?}"),
        }
    })?;
    Ok((c1, state, shared))
}

/// The first half with `m` drawn here, behind the RNG health gate: `m` and `c1`.
#[uniffi::export]
pub fn mlkem768_encapsulate1(header: Vec<u8>) -> Result<MlKemFirstHalf, CoreError> {
    let header = fixed::<MLKEM768_KEY_HEADER_BYTES>("ml-kem key header", &header)?;
    rng::require_healthy()?;
    let mut m = Zeroizing::new([0u8; ENCAPS_RANDOMNESS_BYTES]);
    rng::fill(&mut *m)?;
    if m.iter().all(|b| *b == 0) {
        return Err(CoreError::RngFailed {
            reason: "the CSPRNG drew an all-zero m".into(),
        });
    }
    let (c1, _state, _shared) = first_half(&header, &m)?;
    Ok(MlKemFirstHalf {
        m: m.to_vec(),
        c1: c1.value.to_vec(),
    })
}

/// `(ρ, H(ek), m) → c1` with `m` supplied. For known-answer tests only: in the
/// braid `m` is drawn by `mlkem768_encapsulate1`.
#[uniffi::export]
pub fn mlkem768_encapsulate1_derand(header: Vec<u8>, m: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let header = fixed::<MLKEM768_KEY_HEADER_BYTES>("ml-kem key header", &header)?;
    let m = m_of(m)?;
    let (c1, _state, _shared) = first_half(&header, &m)?;
    Ok(c1.value.to_vec())
}

/// `(ρ, H(ek), t̂, m, c1) → (c2, K)`, once the whole key is held, after checking it:
/// a vector whose hash with `ρ` is not the header's `H(ek)` is `PqEkMismatch`; a key
/// FIPS 203's encapsulation-key check refuses is `PqEkInvalid`; a `c1` this header
/// and `m` do not make is `PqC1Mismatch`.
#[uniffi::export]
pub fn mlkem768_encapsulate2(
    header: Vec<u8>,
    vector: Vec<u8>,
    m: Vec<u8>,
    c1: Vec<u8>,
) -> Result<MlKemSecondHalf, CoreError> {
    let header = fixed::<MLKEM768_KEY_HEADER_BYTES>("ml-kem key header", &header)?;
    let vector = fixed::<MLKEM768_KEY_VECTOR_BYTES>("ml-kem key vector", &vector)?;
    let m = m_of(m)?;
    let sent_c1 = fixed::<MLKEM768_C1_BYTES>("ml-kem c1", &c1)?;

    let mut ek = [0u8; MLKEM768_PUBLIC_KEY_BYTES];
    ek[..MLKEM768_KEY_VECTOR_BYTES].copy_from_slice(&vector);
    ek[MLKEM768_KEY_VECTOR_BYTES..].copy_from_slice(&header[..RHO_BYTES]);
    if libcrux_sha3::sha256(&ek)[..] != header[RHO_BYTES..] {
        return Err(CoreError::PqEkMismatch);
    }
    if !mlkem768::validate_public_key(&MlKem768PublicKey::from(ek)) {
        return Err(CoreError::PqEkInvalid);
    }
    let (c1, state, shared) = first_half(&header, &m)?;
    // Public bytes: an ordinary comparison.
    if c1.value != sent_c1 {
        return Err(CoreError::PqC1Mismatch);
    }
    let c2 = incremental::encapsulate2(&state, &vector);
    Ok(MlKemSecondHalf {
        c2: c2.value.to_vec(),
        shared_secret: shared.to_vec(),
    })
}

/// The key owner's decapsulation of `c1 ∥ c2` with its 64-byte seed: FIPS 203
/// decapsulation, implicit rejection included (a wrong ciphertext gives another `K`,
/// never an error). The expanded key is built into, and wiped from, this crate's
/// own buffer.
#[uniffi::export]
pub fn mlkem768_decapsulate_parts(
    c1: Vec<u8>,
    c2: Vec<u8>,
    seed: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let c1 = incremental::Ciphertext1 {
        value: fixed::<MLKEM768_C1_BYTES>("ml-kem c1", &c1)?,
    };
    let c2 = incremental::Ciphertext2 {
        value: fixed::<MLKEM768_C2_BYTES>("ml-kem c2", &c2)?,
    };
    let seed = seed_of(seed)?;
    let dk = expanded_key(&seed);
    let k = Zeroizing::new(incremental::decapsulate_compressed_key(&dk, &c1, &c2));
    Ok(k.to_vec())
}

const _: () = assert!(MLKEM768_C1_BYTES + MLKEM768_C2_BYTES == MLKEM768_CIPHERTEXT_BYTES);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mlkem::{keygen_array, mlkem768_decapsulate_with_seed, mlkem768_encapsulate_derand};

    #[test]
    fn the_expanded_key_is_fips_203s_and_the_split_is_libcrux_pk1_and_pk2() {
        let seed = [0x13u8; 64];
        let (pk, sk) = keygen_array(&seed);
        assert_eq!(expanded_key(&seed)[..], sk.as_slice()[..]);
        let ours = mlkem768_split_key_from_seed(seed.to_vec()).unwrap();
        let theirs = incremental::KeyPairCompressedBytes::from_seed(seed);
        assert_eq!(ours.header, theirs.pk1().to_vec());
        assert_eq!(ours.vector, theirs.pk2().to_vec());
        assert_eq!(&ours.header[32..], &libcrux_sha3::sha256(pk.as_slice())[..]);
    }

    #[test]
    fn the_halves_are_one_fips_203_encapsulation() {
        crate::rng::health_check().unwrap();
        let seed = [0x42u8; 64];
        let key = mlkem768_split_key_from_seed(seed.to_vec()).unwrap();
        let first = mlkem768_encapsulate1(key.header.clone()).unwrap();
        assert_eq!(
            mlkem768_encapsulate1_derand(key.header.clone(), first.m.clone()).unwrap(),
            first.c1
        );
        let second = mlkem768_encapsulate2(
            key.header.clone(),
            key.vector.clone(),
            first.m.clone(),
            first.c1.clone(),
        )
        .unwrap();
        let ek = [key.vector.clone(), key.header[..32].to_vec()].concat();
        let whole = mlkem768_encapsulate_derand(ek, first.m.clone()).unwrap();
        let ct = [first.c1.clone(), second.c2.clone()].concat();
        assert_eq!(ct, whole.ciphertext);
        assert_eq!(second.shared_secret, whole.shared_secret);
        assert_eq!(
            mlkem768_decapsulate_parts(first.c1, second.c2, seed.to_vec()).unwrap(),
            second.shared_secret
        );
        assert_eq!(
            mlkem768_decapsulate_with_seed(ct, seed.to_vec()).unwrap(),
            second.shared_secret
        );
    }

    #[test]
    fn checks_the_whole_key_then_the_c1_before_c2() {
        let key = mlkem768_split_key_from_seed(vec![7u8; 64]).unwrap();
        let m = vec![1u8; 32];
        let c1 = mlkem768_encapsulate1_derand(key.header.clone(), m.clone()).unwrap();
        // MUTATION: the hash check dropped — a vector the header never named is encapsulated to.
        let mut edited = key.vector.clone();
        edited[0] ^= 1;
        assert!(matches!(
            mlkem768_encapsulate2(key.header.clone(), edited, m.clone(), c1.clone()),
            Err(CoreError::PqEkMismatch)
        ));
        // A coefficient ≥ q under a header that names it honestly: only FIPS 203's check refuses it.
        // MUTATION: the modulus check dropped — a non-canonical key is encapsulated to.
        let mut bad = key.vector.clone();
        bad[0] = 0xFF;
        bad[1] |= 0x0F;
        let ek = [bad.clone(), key.header[..32].to_vec()].concat();
        let header = [
            key.header[..32].to_vec(),
            libcrux_sha3::sha256(&ek).to_vec(),
        ]
        .concat();
        assert!(matches!(
            mlkem768_encapsulate2(header, bad, m.clone(), c1.clone()),
            Err(CoreError::PqEkInvalid)
        ));
        // MUTATION: c1 not compared — a c2 made for another exchange than the c1 sent.
        let other = mlkem768_split_key_from_seed(vec![8u8; 64]).unwrap();
        assert!(matches!(
            mlkem768_encapsulate2(other.header, other.vector, m.clone(), c1.clone()),
            Err(CoreError::PqC1Mismatch)
        ));
        // MUTATION: an all-zero m accepted — K computable from H(ek) alone.
        assert!(matches!(
            mlkem768_encapsulate2(key.header.clone(), key.vector.clone(), vec![0; 32], c1),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(mlkem768_encapsulate1_derand(key.header, vec![0; 32]).is_err());
    }
}
