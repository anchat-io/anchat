//! Authenticated encryption.
//!
//! `crypto_secretbox` (RustCrypto's NaCl-compatible XSalsa20-Poly1305): the
//! same box tweetnacl's `secretbox` makes — `tag || ciphertext` under an
//! extended nonce — which the protocol keeps for everything sealed at rest and in envelopes.
//! Files are not boxes: they are the STREAM format of `stream.rs`,
//! which replaced the AES-GCM attachment envelope this module also served.

use crypto_secretbox::aead::generic_array::typenum::Unsigned;
use crypto_secretbox::aead::{generic_array::GenericArray, Aead, AeadCore, KeyInit};
use crypto_secretbox::XSalsa20Poly1305;
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};

// The sizes of the primitives are READ from the crates that define them, never
// written again here: the AEAD overhead is a wire fact (`wireSizes.json`,
// `aeadOverheadBytes`), and a literal in this file would be a second copy of it.
// `tests/vectors.rs` pins the crate's tag size to the facts file.
pub const SECRETBOX_NONCE_BYTES: usize =
    <<XSalsa20Poly1305 as AeadCore>::NonceSize as Unsigned>::USIZE;
pub const SECRETBOX_TAG_BYTES: usize = <<XSalsa20Poly1305 as AeadCore>::TagSize as Unsigned>::USIZE;

pub(crate) fn secretbox_seal_raw(
    key: &[u8; 32],
    nonce: &[u8; SECRETBOX_NONCE_BYTES],
    plaintext: &[u8],
) -> Result<Vec<u8>, CoreError> {
    let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(key));
    cipher
        .encrypt(GenericArray::from_slice(nonce), plaintext)
        .map_err(|_| CoreError::Internal {
            reason: "secretbox refused to seal".into(),
        })
}

/// `nacl.secretbox(message, nonce, key)`: `tag || ciphertext`.
#[uniffi::export]
pub fn secretbox_seal(
    key: Vec<u8>,
    nonce: Vec<u8>,
    plaintext: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let key = Zeroizing::new(fixed::<32>("secretbox key", &key)?);
    let nonce = fixed::<{ SECRETBOX_NONCE_BYTES }>("secretbox nonce", &nonce)?;
    let plaintext = Zeroizing::new(plaintext);
    secretbox_seal_raw(&key, &nonce, &plaintext)
}

/// `nacl.secretbox.open`. A failed tag is `AuthenticationFailed`: the caller
/// distinguishes it from a malformed input (`InvalidLength`).
#[uniffi::export]
pub fn secretbox_open(key: Vec<u8>, nonce: Vec<u8>, boxed: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let key = Zeroizing::new(fixed::<32>("secretbox key", &key)?);
    let nonce = fixed::<{ SECRETBOX_NONCE_BYTES }>("secretbox nonce", &nonce)?;
    if boxed.len() < SECRETBOX_TAG_BYTES {
        return Err(CoreError::InvalidLength {
            what: "secretbox".into(),
            expected: SECRETBOX_TAG_BYTES as u32,
            got: boxed.len() as u32,
        });
    }
    let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(&*key));
    cipher
        .decrypt(GenericArray::from_slice(&nonce), boxed.as_slice())
        .map_err(|_| CoreError::AuthenticationFailed)
}
