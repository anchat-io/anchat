//! `anchat-crypto-core`: the one native crypto core.
//!
//! A single Rust crate behind a uniffi surface; `uniffi-bindgen-react-native`
//! turns it into a JSI TurboModule for the app and into a Node addon binding for
//! Jest, so the code under test is the code on the phone.
//!
//! Single primitives are synchronous. Bulk or slow work (a prekey batch,
//! Argon2id) is `async` and runs on its own thread.

uniffi::setup_scaffolding!();

mod curve;
mod deposit;
mod erasure;
mod error;
mod glog_blind;
mod glog_keys;
mod glog_seal;
mod kdf;
mod localblob;
mod mlkem;
mod mlkem_incremental;
mod p256;
mod padme;
mod pin;
mod poprf;
mod prekeys;
mod rng;
mod stream;
mod symmetric;
mod voprf;
mod wire_sizes_gen;
mod worker;

pub use curve::*;
pub use deposit::*;
pub use erasure::*;
pub use error::CoreError;
pub use glog_blind::*;
pub use glog_keys::*;
pub use glog_seal::*;
pub use kdf::*;
pub use localblob::*;
pub use mlkem::*;
pub use mlkem_incremental::*;
pub use p256::*;
pub use padme::padme;
pub use pin::*;
pub use poprf::*;
pub use prekeys::*;
pub use stream::*;
pub use symmetric::*;
pub use voprf::*;

/// What a build of the core reports about itself. The TS facade compares it to
/// the version the app was built against and refuses to boot on a mismatch.
#[derive(uniffi::Record)]
pub struct CoreInfo {
    pub version: String,
    pub crates: Vec<String>,
}

#[uniffi::export]
pub fn core_info() -> CoreInfo {
    CoreInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        crates: vec![
            "x25519-dalek".into(),
            "ed25519-dalek".into(),
            "libcrux-ml-kem".into(),
            "libcrux-sha3".into(),
            "crypto_secretbox".into(),
            "hkdf".into(),
            "hmac".into(),
            "sha2".into(),
            "p256".into(),
            "argon2".into(),
            "chacha20poly1305".into(),
            "voprf".into(),
            "curve25519-dalek".into(),
            "getrandom".into(),
            "zeroize".into(),
        ],
    }
}

/// Run the boot-time RNG check. Idempotent once it has passed.
#[uniffi::export]
pub fn rng_health_check() -> Result<(), error::CoreError> {
    rng::health_check()
}

/// Throws `RngNotChecked` unless the boot-time check has passed.
#[uniffi::export]
pub fn rng_require_healthy() -> Result<(), error::CoreError> {
    rng::require_healthy()
}

/// `length` random bytes from the platform CSPRNG, behind the health gate.
#[uniffi::export]
pub fn random_bytes(length: u32) -> Result<Vec<u8>, error::CoreError> {
    rng::random_vec(length as usize)
}
