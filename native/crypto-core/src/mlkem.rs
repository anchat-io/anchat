//! ML-KEM-768 (NIST FIPS 203).
//!
//! Crate: `libcrux-ml-kem`, the formally verified implementation (hax/F*,
//! panic-freedom and functional correctness against the spec) that deployed
//! post-quantum ratchets have adopted. Key generation is
//! FIPS 203 `ML-KEM.KeyGen_internal(d, z)` from the 64-byte seed `d || z`,
//! which is what the app stores instead of the 2400-byte expanded key —
//! and what `@noble/post-quantum`'s `ml_kem768.keygen(seed)` computes, byte
//! for byte (pinned by `tests/vectors/crypto-core.json`).

use libcrux_ml_kem::mlkem768::{self, MlKem768Ciphertext, MlKem768PrivateKey, MlKem768PublicKey};
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};
use crate::rng;

pub const MLKEM768_SEED_BYTES: usize = 64;
pub const MLKEM768_PUBLIC_KEY_BYTES: usize = 1184;
pub const MLKEM768_SECRET_KEY_BYTES: usize = 2400;
pub const MLKEM768_CIPHERTEXT_BYTES: usize = 1088;
pub const MLKEM768_SHARED_SECRET_BYTES: usize = 32;
const ENCAPS_RANDOMNESS_BYTES: usize = 32;

#[derive(uniffi::Record)]
pub struct MlKemKeyPair {
    pub public_key: Vec<u8>,
    /// The expanded 2400-byte decapsulation key (FIPS 203 layout).
    pub secret_key: Vec<u8>,
}

#[derive(uniffi::Record)]
pub struct MlKemEncapsulation {
    pub ciphertext: Vec<u8>,
    pub shared_secret: Vec<u8>,
}

pub(crate) fn keygen_array(seed: &[u8; 64]) -> (MlKem768PublicKey, MlKem768PrivateKey) {
    let pair = mlkem768::generate_key_pair(*seed);
    let (sk, pk) = pair.into_parts();
    (pk, sk)
}

/// Deterministic keygen from the 64-byte seed. Same seed, same pair.
#[uniffi::export]
pub fn mlkem768_keygen(seed: Vec<u8>) -> Result<MlKemKeyPair, CoreError> {
    let seed = Zeroizing::new(fixed::<64>("ml-kem seed", &seed)?);
    let (pk, sk) = keygen_array(&seed);
    Ok(MlKemKeyPair {
        public_key: pk.as_slice().to_vec(),
        secret_key: sk.as_slice().to_vec(),
    })
}

/// Only the public key of a seed: what a prekey publishes, with no expanded
/// secret copied across the boundary.
#[uniffi::export]
pub fn mlkem768_public_key_from_seed(seed: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let seed = Zeroizing::new(fixed::<64>("ml-kem seed", &seed)?);
    let (pk, _sk) = keygen_array(&seed);
    Ok(pk.as_slice().to_vec())
}

pub(crate) fn public_key(bytes: &[u8]) -> Result<MlKem768PublicKey, CoreError> {
    let arr = fixed::<{ MLKEM768_PUBLIC_KEY_BYTES }>("ml-kem public key", bytes)?;
    let pk = MlKem768PublicKey::from(arr);
    // FIPS 203 §7.2 input check: every coefficient must be reduced mod q.
    if !mlkem768::validate_public_key(&pk) {
        return Err(CoreError::InvalidInput {
            reason: "ml-kem public key failed the FIPS 203 modulus check".into(),
        });
    }
    Ok(pk)
}

/// Encapsulate to a public key with the platform CSPRNG, behind the health gate.
#[uniffi::export]
pub fn mlkem768_encapsulate(public_key_bytes: Vec<u8>) -> Result<MlKemEncapsulation, CoreError> {
    rng::require_healthy()?;
    let m = Zeroizing::new(rng::random_array::<ENCAPS_RANDOMNESS_BYTES>()?);
    encapsulate_with(&public_key_bytes, &m)
}

/// Encapsulation with the 32 bytes of randomness supplied. For known-answer
/// tests only; a caller that draws its own `m` owns the consequences.
#[uniffi::export]
pub fn mlkem768_encapsulate_derand(
    public_key_bytes: Vec<u8>,
    randomness: Vec<u8>,
) -> Result<MlKemEncapsulation, CoreError> {
    let m = Zeroizing::new(fixed::<ENCAPS_RANDOMNESS_BYTES>(
        "ml-kem randomness",
        &randomness,
    )?);
    encapsulate_with(&public_key_bytes, &m)
}

/// Encapsulation with a given `m`, for `seal_to_key` (`glog_seal.rs`) and
/// nothing else. Its randomised form draws `m` from the gated CSPRNG, as
/// `mlkem768_encapsulate` does. Its DERANDOMISED form is the one production path
/// that hands ML-KEM an `m` the core did not draw (`mlkem768_encapsulate_derand`
/// above stays the known-answer-test door), and this is why that is safe there:
///
/// - FIPS 203 needs `m` to be unpredictable to anyone but the encapsulator and
///   never reused with another plaintext. `seal_to_key` derives it as
///   HKDF-SHA256(seed, label ‖ context ‖ class ‖ SHA-256(plaintext)), with a seed of
///   32 random bytes the caller draws per recipient per set (the wrap's `seed_m`),
///   so `m` is as unpredictable as that seed, and a seed reused with another
///   plaintext gives another `m` (and another ephemeral X25519 key);
/// - the same seed with the same plaintext gives the same `m`, the same
///   ciphertext and the same key: the SAME seal, byte for byte, which is the point
///   (every admin recomputes one wrap). It never encrypts a
///   second plaintext under one key;
/// - whoever holds the seed can recompute the shared secret, so the seed is as
///   secret as what the seal carries. The design states it (the admin layer
///   that records `seed_m` already holds the plaintext).
pub(crate) fn encapsulate_for_seal(
    pk: &MlKem768PublicKey,
    m: &[u8; ENCAPS_RANDOMNESS_BYTES],
) -> (
    MlKem768Ciphertext,
    Zeroizing<[u8; MLKEM768_SHARED_SECRET_BYTES]>,
) {
    let (ct, ss) = mlkem768::encapsulate(pk, *m);
    (ct, Zeroizing::new(ss))
}

fn encapsulate_with(
    public_key_bytes: &[u8],
    m: &[u8; ENCAPS_RANDOMNESS_BYTES],
) -> Result<MlKemEncapsulation, CoreError> {
    let pk = public_key(public_key_bytes)?;
    let (ct, ss) = mlkem768::encapsulate(&pk, *m);
    Ok(MlKemEncapsulation {
        ciphertext: ct.as_slice().to_vec(),
        shared_secret: ss.to_vec(),
    })
}

fn ciphertext(bytes: &[u8]) -> Result<MlKem768Ciphertext, CoreError> {
    let arr = fixed::<{ MLKEM768_CIPHERTEXT_BYTES }>("ml-kem ciphertext", bytes)?;
    Ok(MlKem768Ciphertext::from(arr))
}

/// Decapsulate with the expanded 2400-byte key. FIPS 203 implicit rejection: a
/// forged ciphertext yields a pseudorandom secret, never an error.
#[uniffi::export]
pub fn mlkem768_decapsulate(
    ciphertext_bytes: Vec<u8>,
    secret_key: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let ct = ciphertext(&ciphertext_bytes)?;
    let sk_arr = Zeroizing::new(fixed::<{ MLKEM768_SECRET_KEY_BYTES }>(
        "ml-kem secret key",
        &secret_key,
    )?);
    let sk = MlKem768PrivateKey::from(*sk_arr);
    Ok(mlkem768::decapsulate(&sk, &ct).to_vec())
}

/// Decapsulate with the 64-byte seed the app actually keeps: the expanded key
/// is derived here and never leaves the core.
#[uniffi::export]
pub fn mlkem768_decapsulate_with_seed(
    ciphertext_bytes: Vec<u8>,
    seed: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let ct = ciphertext(&ciphertext_bytes)?;
    let seed = Zeroizing::new(fixed::<64>("ml-kem seed", &seed)?);
    let (_pk, sk) = keygen_array(&seed);
    Ok(mlkem768::decapsulate(&sk, &ct).to_vec())
}
