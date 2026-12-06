//! ECDSA over P-256: VERIFICATION only (the device key's attestation path).
//!
//! The device keys of the hardware (`modules/anchat-device-key`: Secure Enclave,
//! StrongBox) sign; the app only ever checks those signatures. Crate: RustCrypto
//! `p256` (constant-time field arithmetic, no unsafe), the curve's reference
//! implementation in Rust.
//!
//! The message is already hashed: the callers hash with SHA-256 first, because
//! what the hardware signs is that digest, and ECDSA takes the digest as given
//! (`verify_prehash`). High-S signatures are accepted: the platforms' signers do
//! not normalize, and the gateway does not either.
//!
//! A malformed input is a refusal (`false`), never a fault, as for Ed25519.

use p256::ecdsa::signature::hazmat::PrehashVerifier;
use p256::ecdsa::{Signature, VerifyingKey};

use crate::error::CoreError;

fn verify(
    signature: Result<Signature, p256::ecdsa::Error>,
    hash: &[u8],
    public_key: &[u8],
) -> bool {
    let Ok(signature) = signature else {
        return false;
    };
    let Ok(key) = VerifyingKey::from_sec1_bytes(public_key) else {
        return false;
    };
    key.verify_prehash(hash, &signature).is_ok()
}

/// Verify `r ‖ s` (64 bytes) over a digest, against a SEC1 public key
/// (uncompressed, 65 bytes, or compressed).
#[uniffi::export]
pub fn p256_verify_raw(signature: Vec<u8>, hash: Vec<u8>, public_key: Vec<u8>) -> bool {
    verify(Signature::from_slice(&signature), &hash, &public_key)
}

/// Verify an ASN.1 DER signature over a digest.
#[uniffi::export]
pub fn p256_verify_der(signature: Vec<u8>, hash: Vec<u8>, public_key: Vec<u8>) -> bool {
    verify(Signature::from_der(&signature), &hash, &public_key)
}

/// Spell a DER signature as `r ‖ s` (the one spelling the server keeps).
#[uniffi::export]
pub fn p256_signature_der_to_raw(signature: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let sig = Signature::from_der(&signature).map_err(|_| CoreError::InvalidInput {
        reason: "not an ASN.1 DER ECDSA signature".into(),
    })?;
    Ok(sig.to_bytes().to_vec())
}
