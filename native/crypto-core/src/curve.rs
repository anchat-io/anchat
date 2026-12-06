//! X25519 and Ed25519.
//!
//! Crates: `x25519-dalek` (RFC 7748, constant time, the curve25519-dalek field
//! arithmetic) and `ed25519-dalek`
//! (RFC 8032; verification is `verify_strict`, see below).

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};
use crate::rng;

pub const X25519_KEY_BYTES: usize = 32;
pub const ED25519_SEED_BYTES: usize = 32;
pub const ED25519_PUBLIC_BYTES: usize = 32;
pub const ED25519_SIGNATURE_BYTES: usize = 64;

/// The curve's base point, u = 9.
const BASEPOINT: [u8; 32] = {
    let mut b = [0u8; 32];
    b[0] = 9;
    b
};

#[derive(uniffi::Record)]
pub struct X25519KeyPair {
    pub secret_key: Vec<u8>,
    pub public_key: Vec<u8>,
}

pub(crate) fn x25519_public_array(secret: &[u8; 32]) -> [u8; 32] {
    x25519_dalek::x25519(*secret, BASEPOINT)
}

/// The public key of a 32-byte X25519 secret (clamped as RFC 7748 says; the
/// same answer as tweetnacl's `scalarMult.base`).
#[uniffi::export]
pub fn x25519_public_key(secret: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let secret = Zeroizing::new(fixed::<32>("x25519 secret", &secret)?);
    Ok(x25519_public_array(&secret).to_vec())
}

/// `X25519(secret, public)`: the RAW 32 bytes, exactly as tweetnacl's
/// `scalarMult` returns them — all zeros for a low-order point. Whether that is
/// refused is the protocol's decision, not this primitive's, so a caller
/// checks (`pqxdh.ts` does) rather than inheriting a behaviour change.
#[uniffi::export]
pub fn x25519_shared_secret(secret: Vec<u8>, peer_public: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let secret = Zeroizing::new(fixed::<32>("x25519 secret", &secret)?);
    let peer = fixed::<32>("x25519 public key", &peer_public)?;
    Ok(x25519_dalek::x25519(*secret, peer).to_vec())
}

/// A fresh X25519 pair from the platform CSPRNG, behind the health gate.
#[uniffi::export]
pub fn x25519_generate() -> Result<X25519KeyPair, CoreError> {
    rng::require_healthy()?;
    let secret = Zeroizing::new(rng::random_array::<32>()?);
    let public = x25519_public_array(&secret);
    Ok(X25519KeyPair {
        secret_key: secret.to_vec(),
        public_key: public.to_vec(),
    })
}

fn signing_key(seed: &[u8]) -> Result<SigningKey, CoreError> {
    let seed = Zeroizing::new(fixed::<32>("ed25519 seed", seed)?);
    Ok(SigningKey::from_bytes(&seed))
}

/// The public key of a 32-byte Ed25519 seed.
#[uniffi::export]
pub fn ed25519_public_key(seed: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    Ok(signing_key(&seed)?.verifying_key().to_bytes().to_vec())
}

/// Deterministic Ed25519 signature (RFC 8032), canonical by construction; the
/// same bytes tweetnacl's `sign.detached` makes for the same seed.
#[uniffi::export]
pub fn ed25519_sign(seed: Vec<u8>, message: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    Ok(signing_key(&seed)?.sign(&message).to_bytes().to_vec())
}

/// A fresh Ed25519 seed from the platform CSPRNG, behind the health gate.
#[uniffi::export]
pub fn ed25519_generate_seed() -> Result<Vec<u8>, CoreError> {
    rng::require_healthy()?;
    Ok(rng::random_array::<32>()?.to_vec())
}

/// Strict verification: the roster chain's definition of a valid
/// signature. `verify_strict` refuses a small-order A, a small-order R and a
/// non-reduced S; the equation is checked on the cofactorless form and R is
/// compared by its canonical encoding, so a non-canonical R cannot match.
/// A non-canonical A is refused explicitly below. The accept/refuse set is
/// pinned by `tests/vectors/roster-chain.json` and the Go side's vectors.
///
/// Malformed input (wrong lengths, undecodable points) is a refusal, not a
/// fault: the answer is `false`.
#[uniffi::export]
pub fn ed25519_verify_strict(signature: Vec<u8>, message: Vec<u8>, public_key: Vec<u8>) -> bool {
    verify_strict(&signature, &message, &public_key)
}

pub(crate) fn verify_strict(signature: &[u8], message: &[u8], public_key: &[u8]) -> bool {
    if signature.len() != ED25519_SIGNATURE_BYTES || public_key.len() != ED25519_PUBLIC_BYTES {
        return false;
    }
    let mut pk = [0u8; 32];
    pk.copy_from_slice(public_key);
    if !is_canonical_y(&pk) {
        return false;
    }
    let Ok(key) = VerifyingKey::from_bytes(&pk) else {
        return false;
    };
    if key.is_weak() {
        return false;
    }
    let mut sig = [0u8; 64];
    sig.copy_from_slice(signature);
    let sig = Signature::from_bytes(&sig);
    key.verify_strict(message, &sig).is_ok()
}

/// y < p (2^255 - 19): the encoding of a point is canonical. The top bit is the
/// sign of x and is not part of y.
pub(crate) fn is_canonical_y(enc: &[u8; 32]) -> bool {
    let mut y = *enc;
    y[31] &= 0x7f;
    // p = 2^255 - 19 = 0x7fff...ffed (little endian: ed ff ... ff 7f)
    if y[31] != 0x7f {
        return true;
    }
    if y[1..31].iter().any(|b| *b != 0xff) {
        return true;
    }
    y[0] < 0xed
}
