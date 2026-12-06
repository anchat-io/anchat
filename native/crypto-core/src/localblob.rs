//! The one format of a local sealed blob (`src/data/crypto/v2/secretStore.ts`):
//!
//! ```text
//! suite(1) || nonce || secretbox( suite(1) || data )
//! ```
//!
//! The suite is written twice. The byte outside the box is a declaration a
//! reader can act on without a key (is this suite one I can read at all?); the
//! byte inside is the authenticated one. The opener compares them, and a
//! disagreement is `SuiteMismatch`: the outer byte, which no key authenticates,
//! was edited. Zero is not a suite, so a blob that begins with a zero byte is
//! `MissingSuite`.
//!
//! WHICH SUITES EXIST IS NOT THIS CRATE'S FACT. The registry lives in the app
//! (`cipherSuite.ts`), and a suite the app cannot read is refused THERE, before
//! the box is touched, as `UnsupportedSuiteError` (the blob is intact: update
//! the app). The core only knows the layout, that zero is no suite, and that the
//! two copies must agree.

use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};
use crate::rng;
use crate::symmetric::{secretbox_seal_raw, SECRETBOX_NONCE_BYTES, SECRETBOX_TAG_BYTES};
use crypto_secretbox::aead::generic_array::GenericArray;
use crypto_secretbox::aead::Aead;
use crypto_secretbox::{KeyInit, XSalsa20Poly1305};

/// The suite byte is one byte wherever a binary format carries it.
const SUITE_BYTES: usize = 1;

#[derive(uniffi::Record)]
pub struct OpenedLocalBlob {
    /// The suite both copies agree on.
    pub suite: u8,
    pub data: Vec<u8>,
}

fn require_suite(suite: u8) -> Result<(), CoreError> {
    if suite == 0 {
        return Err(CoreError::MissingSuite);
    }
    Ok(())
}

pub(crate) fn seal_with_nonce(
    wrap_key: &[u8; 32],
    suite: u8,
    nonce: &[u8; SECRETBOX_NONCE_BYTES],
    data: &[u8],
) -> Result<Vec<u8>, CoreError> {
    require_suite(suite)?;
    let mut inner = Zeroizing::new(Vec::with_capacity(SUITE_BYTES + data.len()));
    inner.push(suite);
    inner.extend_from_slice(data);
    let boxed = secretbox_seal_raw(wrap_key, nonce, &inner)?;
    let mut out = Vec::with_capacity(SUITE_BYTES + nonce.len() + boxed.len());
    out.push(suite);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&boxed);
    Ok(out)
}

/// Seal under a fresh random nonce, behind the health gate.
pub(crate) fn seal(wrap_key: &[u8; 32], suite: u8, data: &[u8]) -> Result<Vec<u8>, CoreError> {
    rng::require_healthy()?;
    let nonce = rng::random_array::<SECRETBOX_NONCE_BYTES>()?;
    seal_with_nonce(wrap_key, suite, &nonce, data)
}

/// Seal `data` as a local blob under `wrap_key`: a fresh nonce from the platform
/// CSPRNG, behind the health gate. Returns the RAW bytes (the app base64-encodes
/// them for storage).
#[uniffi::export]
pub fn local_blob_seal(wrap_key: Vec<u8>, suite: u8, data: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let wrap_key = Zeroizing::new(fixed::<32>("wrap key", &wrap_key)?);
    let data = Zeroizing::new(data);
    seal(&wrap_key, suite, &data)
}

/// Known-answer tests only: the nonce is supplied.
#[uniffi::export]
pub fn local_blob_seal_derand(
    wrap_key: Vec<u8>,
    suite: u8,
    nonce: Vec<u8>,
    data: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let wrap_key = Zeroizing::new(fixed::<32>("wrap key", &wrap_key)?);
    let nonce = fixed::<{ SECRETBOX_NONCE_BYTES }>("secretbox nonce", &nonce)?;
    let data = Zeroizing::new(data);
    seal_with_nonce(&wrap_key, suite, &nonce, &data)
}

/// Open a local blob. In the order the app's reader asks:
///
/// 1. too short for a suite, a nonce and a box: `InvalidLength`;
/// 2. a zero first byte: `MissingSuite` (before any key is used);
/// 3. a box that does not authenticate: `AuthenticationFailed`;
/// 4. the inside suite not equal to the outside one: `SuiteMismatch`.
///
/// Whether the suite is one this build can READ is the caller's question, asked
/// before this call.
#[uniffi::export]
pub fn local_blob_open(wrap_key: Vec<u8>, blob: Vec<u8>) -> Result<OpenedLocalBlob, CoreError> {
    let wrap_key = Zeroizing::new(fixed::<32>("wrap key", &wrap_key)?);
    open(&wrap_key, &blob)
}

pub(crate) fn open(wrap_key: &[u8; 32], blob: &[u8]) -> Result<OpenedLocalBlob, CoreError> {
    let minimum = SUITE_BYTES + SECRETBOX_NONCE_BYTES + SECRETBOX_TAG_BYTES + SUITE_BYTES;
    if blob.len() < minimum {
        return Err(CoreError::InvalidLength {
            what: "sealed blob".into(),
            expected: minimum as u32,
            got: blob.len() as u32,
        });
    }
    let declared = blob[0];
    require_suite(declared)?;
    let (nonce, boxed) = blob[SUITE_BYTES..].split_at(SECRETBOX_NONCE_BYTES);
    let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(wrap_key));
    let inner = Zeroizing::new(
        cipher
            .decrypt(GenericArray::from_slice(nonce), boxed)
            .map_err(|_| CoreError::AuthenticationFailed)?,
    );
    let bound = inner[0];
    if bound != declared {
        return Err(CoreError::SuiteMismatch { declared, bound });
    }
    Ok(OpenedLocalBlob {
        suite: bound,
        data: inner[SUITE_BYTES..].to_vec(),
    })
}
