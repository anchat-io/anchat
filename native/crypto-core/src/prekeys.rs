//! Prekey generation — the batch that froze the JS thread.
//!
//! One call draws N prekeys, seals each one's private halves under the wrap
//! key, and returns only the public halves and the sealed blobs. The private
//! X25519 key and the ML-KEM seed exist in this core's memory for the length of
//! one iteration and are zeroized on drop; they never cross into JS.
//!
//! RANDOM, never derived from the account seed: with a stolen seed, three
//! of PQXDH's four DH legs are already recoverable, and `DH(EK_a, OPK_b)`
//! resists only because the private half was random and then destroyed.

use std::collections::HashSet;

use zeroize::Zeroizing;

use crate::curve::x25519_public_array;
use crate::error::{fixed, CoreError};
use crate::localblob;
use crate::mlkem::keygen_array;
use crate::rng;
use crate::worker::run_blocking;

/// `x25519_priv(32) || mlkem_seed(64)`: the plaintext `secretStore` seals.
const PREKEY_PLAINTEXT_BYTES: usize = 96;

#[derive(uniffi::Record)]
pub struct SealedPrekey {
    pub key_id: String,
    pub x25519_public: Vec<u8>,
    pub mlkem_public: Vec<u8>,
    /// A local sealed blob (`localblob.rs`): `suite || nonce || secretbox(suite
    /// || x25519_priv || mlkem_seed)`. The bytes `secretStore` base64-encodes into
    /// `device_prekey_secrets.sealed_secret`, and its `openPrekeySecret` opens.
    pub sealed_secret: Vec<u8>,
}

pub(crate) fn generate_blocking(
    wrap_key: &[u8],
    key_ids: Vec<String>,
    suite: u8,
) -> Result<Vec<SealedPrekey>, CoreError> {
    rng::require_healthy()?;
    let wrap_key = Zeroizing::new(fixed::<32>("wrap key", wrap_key)?);
    // A repeated id would collide with an existing row and the server's
    // INSERT OR IGNORE would drop the new key silently, leaving a private half
    // whose public half was never published.
    let mut seen = HashSet::new();
    for id in &key_ids {
        if !seen.insert(id.as_str()) {
            return Err(CoreError::InvalidInput {
                reason: "a prekey id appears twice in one batch".into(),
            });
        }
    }

    let mut out = Vec::with_capacity(key_ids.len());
    for key_id in key_ids {
        let x_secret = Zeroizing::new(rng::random_array::<32>()?);
        let mlkem_seed = Zeroizing::new(rng::random_array::<64>()?);
        let x_public = x25519_public_array(&x_secret);
        let (mlkem_public, _expanded) = keygen_array(&mlkem_seed);

        let mut plaintext = Zeroizing::new([0u8; PREKEY_PLAINTEXT_BYTES]);
        plaintext[..32].copy_from_slice(&*x_secret);
        plaintext[32..].copy_from_slice(&*mlkem_seed);
        let sealed_secret = localblob::seal(&wrap_key, suite, &*plaintext)?;

        out.push(SealedPrekey {
            key_id,
            x25519_public: x_public.to_vec(),
            mlkem_public: mlkem_public.as_slice().to_vec(),
            sealed_secret,
        });
    }
    Ok(out)
}

/// Draw `key_ids.len()` prekeys on a worker thread, sealing each under `suite`
/// (the app's suite registry decides which; zero is refused as `MissingSuite`).
/// Throws `RngNotChecked` if the boot-time check has not passed.
#[uniffi::export]
pub async fn generate_sealed_prekeys(
    wrap_key: Vec<u8>,
    key_ids: Vec<String>,
    suite: u8,
) -> Result<Vec<SealedPrekey>, CoreError> {
    // Fail on the caller's side, before a thread is started, when the gate is shut.
    rng::require_healthy()?;
    run_blocking(move || {
        let wrap_key = Zeroizing::new(wrap_key);
        generate_blocking(&wrap_key, key_ids, suite)
    })
    .await
}
