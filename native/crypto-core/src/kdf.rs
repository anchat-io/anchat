//! Hashes, MACs and key derivation.
//!
//! RustCrypto `sha2`, `hmac`, `hkdf` and `argon2` (the reference
//! password-hashing implementation, pure Rust, with the memory blocks
//! zeroized after use).

use argon2::{Algorithm, Argon2, Block, Params, Version};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256, Sha512};
use zeroize::Zeroizing;

use crate::error::CoreError;
use crate::worker::run_blocking;

type HmacSha256 = Hmac<Sha256>;
type HmacSha512 = Hmac<Sha512>;

#[uniffi::export]
pub fn sha256(data: Vec<u8>) -> Vec<u8> {
    Sha256::digest(&data).to_vec()
}

#[uniffi::export]
pub fn sha512(data: Vec<u8>) -> Vec<u8> {
    Sha512::digest(&data).to_vec()
}

#[uniffi::export]
pub fn hmac_sha256(key: Vec<u8>, data: Vec<u8>) -> Vec<u8> {
    let key = Zeroizing::new(key);
    // HMAC accepts a key of any length; `new_from_slice` cannot fail for it.
    let mut mac = HmacSha256::new_from_slice(&key).expect("HMAC takes any key length");
    mac.update(&data);
    mac.finalize().into_bytes().to_vec()
}

#[uniffi::export]
pub fn hmac_sha512(key: Vec<u8>, data: Vec<u8>) -> Vec<u8> {
    let key = Zeroizing::new(key);
    let mut mac = HmacSha512::new_from_slice(&key).expect("HMAC takes any key length");
    mac.update(&data);
    mac.finalize().into_bytes().to_vec()
}

/// HKDF-SHA256 (RFC 5869). An empty `salt` is the RFC's "no salt" (HashLen
/// zeros), which is what `@noble/hashes` does with `undefined`. `length` is at
/// most 255 * 32.
#[uniffi::export]
pub fn hkdf_sha256(
    ikm: Vec<u8>,
    salt: Vec<u8>,
    info: Vec<u8>,
    length: u32,
) -> Result<Vec<u8>, CoreError> {
    let ikm = Zeroizing::new(ikm);
    let salt_opt = if salt.is_empty() {
        None
    } else {
        Some(salt.as_slice())
    };
    let hk = Hkdf::<Sha256>::new(salt_opt, &ikm);
    let mut okm = vec![0u8; length as usize];
    hk.expand(&info, &mut okm)
        .map_err(|_| CoreError::InvalidInput {
            reason: format!("hkdf output length {length} exceeds 255 * 32"),
        })?;
    Ok(okm)
}

// --- PBKDF2-HMAC-SHA512 (RFC 8018 §5.2) ---------------------------------------
//
// The BIP-39 seed: PBKDF2-HMAC-SHA512(NFKD(phrase), "mnemonic" ‖ NFKD(passphrase),
// 2048, 64). It ran in JavaScript, synchronously on the JS
// thread, several times per signup; here it is the core's HMAC-SHA512 (the `hmac`
// crate the rest of this file uses), on a worker thread. Built on HMAC directly
// rather than another crate: F(P, S, c, i) = U_1 ^ ... ^ U_c, U_1 = PRF(P, S ‖
// INT(i)), U_j = PRF(P, U_{j-1}); T_1 ‖ T_2 ‖ ... truncated to the length.
//
// THE BOUND: 1..=1_000_000 iterations, 1..=1024 output bytes. BIP-39 asks 2048;
// the bound keeps a caller from asking a phone for minutes of work.
pub const PBKDF2_MAX_ITERATIONS: u32 = 1_000_000;
pub const PBKDF2_MAX_OUTPUT_BYTES: u32 = 1024;
const SHA512_BYTES: usize = 64;

pub(crate) fn pbkdf2_hmac_sha512_blocking(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    length: u32,
) -> Result<Vec<u8>, CoreError> {
    let bound = format!(
        "iterations 1..={PBKDF2_MAX_ITERATIONS}, output 1..={PBKDF2_MAX_OUTPUT_BYTES} bytes"
    );
    if iterations < 1 || iterations > PBKDF2_MAX_ITERATIONS {
        return Err(CoreError::KdfParams {
            reason: format!("pbkdf2 iterations={iterations} is outside the bound ({bound})"),
        });
    }
    if length < 1 || length > PBKDF2_MAX_OUTPUT_BYTES {
        return Err(CoreError::KdfParams {
            reason: format!("pbkdf2 output {length} bytes is outside the bound ({bound})"),
        });
    }
    // The keyed PRF once; every U is a clone of it (the HMAC pads are computed once).
    let prf = HmacSha512::new_from_slice(password).expect("HMAC takes any key length");
    let length = length as usize;
    let mut out = Vec::with_capacity(length);
    let mut index: u32 = 1;
    while out.len() < length {
        let mut mac = prf.clone();
        mac.update(salt);
        mac.update(&index.to_be_bytes());
        let mut u = Zeroizing::new([0u8; SHA512_BYTES]);
        u.copy_from_slice(&mac.finalize().into_bytes());
        let mut t = Zeroizing::new(*u);
        for _ in 1..iterations {
            let mut mac = prf.clone();
            mac.update(u.as_slice());
            u.copy_from_slice(&mac.finalize().into_bytes());
            for (a, b) in t.iter_mut().zip(u.iter()) {
                *a ^= b;
            }
        }
        let take = SHA512_BYTES.min(length - out.len());
        out.extend_from_slice(&t[..take]);
        index += 1;
    }
    Ok(out)
}

/// PBKDF2-HMAC-SHA512 (RFC 8018) on a worker thread: `length` bytes from
/// `iterations` rounds. The BIP-39 seed is (phrase, "mnemonic" ‖ passphrase, 2048, 64).
#[uniffi::export]
pub async fn pbkdf2_hmac_sha512(
    password: Vec<u8>,
    salt: Vec<u8>,
    iterations: u32,
    length: u32,
) -> Result<Vec<u8>, CoreError> {
    run_blocking(move || {
        let password = Zeroizing::new(password);
        pbkdf2_hmac_sha512_blocking(&password, &salt, iterations, length)
    })
    .await
}

/// What the core will run. The app's own ceiling (`RECOVERY_KDF_CEILING`) is the
/// same numbers; the core refuses past them too, because it is the thing that
/// allocates: a hostile server's parameters must not be able to ask a phone for
/// more memory than the product ever uses.
pub const ARGON2_MAX_MEMORY_KIB: u32 = 1_048_576;
pub const ARGON2_MAX_PASSES: u32 = 10;
pub const ARGON2_MAX_LANES: u32 = 4;

pub(crate) fn argon2id_blocking(
    password: &[u8],
    salt: &[u8],
    memory_kib: u32,
    passes: u32,
    lanes: u32,
    version: u32,
    tag_length: u32,
) -> Result<Vec<u8>, CoreError> {
    if memory_kib > ARGON2_MAX_MEMORY_KIB || passes > ARGON2_MAX_PASSES || lanes > ARGON2_MAX_LANES
    {
        return Err(CoreError::KdfParams {
            reason: format!(
                "m={memory_kib} t={passes} p={lanes} is past what this core runs \
                 (m<={ARGON2_MAX_MEMORY_KIB}, t<={ARGON2_MAX_PASSES}, p<={ARGON2_MAX_LANES})"
            ),
        });
    }
    let version = Version::try_from(version).map_err(|e| CoreError::KdfParams {
        reason: format!("argon2 version {version:#x}: {e}"),
    })?;
    let params =
        Params::new(memory_kib, passes, lanes, Some(tag_length as usize)).map_err(|e| {
            CoreError::KdfParams {
                reason: e.to_string(),
            }
        })?;
    let blocks = params.block_count();
    let argon = Argon2::new(Algorithm::Argon2id, version, params);
    let mut memory = Zeroizing::new(vec![Block::default(); blocks]);
    let mut out = vec![0u8; tag_length as usize];
    argon
        .hash_password_into_with_memory(password, salt, &mut out, memory.as_mut_slice())
        .map_err(|e| CoreError::KdfParams {
            reason: e.to_string(),
        })?;
    Ok(out)
}

/// Argon2id (RFC 9106) on a worker thread. `memory_kib` is KiB, `passes` is t,
/// `lanes` is p, `version` 0x13 (1.3) or 0x10; the tag is `tag_length` bytes.
#[uniffi::export]
pub async fn argon2id(
    password: Vec<u8>,
    salt: Vec<u8>,
    memory_kib: u32,
    passes: u32,
    lanes: u32,
    version: u32,
    tag_length: u32,
) -> Result<Vec<u8>, CoreError> {
    run_blocking(move || {
        let password = Zeroizing::new(password);
        argon2id_blocking(
            &password, &salt, memory_kib, passes, lanes, version, tag_length,
        )
    })
    .await
}

// --- scrypt (RFC 7914) ---------------------------------------------------------
//
// Crate: RustCrypto `scrypt`. The wallet SDK (`@rootwallet-io/root-core`) seals the
// wallet vault with scrypt at N = 2^18, r = 8, p = 1 (256 MiB), and has no
// fallback that is fast on Hermes: pure JS takes minutes. It exposes ONE seam,
// `setNativeScrypt`, which `src/data/crypto/core/sdkSeams.ts` fills with this.
//
// THE BOUND, stated once (and the SDK's own for a vault it opens): N a power of
// two in 2^1..2^20, r in 1..=32, p in 1..=16, memory 128 * N * r at most 1 GiB,
// output 1..=1024 bytes. It covers the SDK's 2^18 / 8 / 1 and every RFC 7914 test
// vector (the largest of which, N = 2^20 / r = 8, is exactly 1 GiB). Past it the
// core refuses by name instead of allocating what a hostile vault asks for.
pub const SCRYPT_MAX_LOG2_N: u32 = 20;
pub const SCRYPT_MAX_R: u32 = 32;
pub const SCRYPT_MAX_P: u32 = 16;
pub const SCRYPT_MAX_MEMORY_BYTES: u64 = 1 << 30;
pub const SCRYPT_MAX_OUTPUT_BYTES: u32 = 1024;

pub(crate) fn scrypt_blocking(
    password: &[u8],
    salt: &[u8],
    n: u64,
    r: u32,
    p: u32,
    length: u32,
) -> Result<Vec<u8>, CoreError> {
    let refuse = |reason: String| CoreError::KdfParams { reason };
    let bound = format!(
        "N a power of two in 2..=2^{SCRYPT_MAX_LOG2_N}, r in 1..={SCRYPT_MAX_R}, p in 1..={SCRYPT_MAX_P}, \
         128*N*r at most {SCRYPT_MAX_MEMORY_BYTES} bytes, output 1..={SCRYPT_MAX_OUTPUT_BYTES} bytes"
    );
    if n < 2 || !n.is_power_of_two() || n > (1u64 << SCRYPT_MAX_LOG2_N) {
        return Err(refuse(format!(
            "scrypt N={n} is outside the bound ({bound})"
        )));
    }
    if r < 1 || r > SCRYPT_MAX_R || p < 1 || p > SCRYPT_MAX_P {
        return Err(refuse(format!(
            "scrypt r={r} p={p} is outside the bound ({bound})"
        )));
    }
    if 128u64 * n * u64::from(r) > SCRYPT_MAX_MEMORY_BYTES {
        return Err(refuse(format!(
            "scrypt N={n} r={r} needs {} bytes, past the bound ({bound})",
            128u64 * n * u64::from(r)
        )));
    }
    if length < 1 || length > SCRYPT_MAX_OUTPUT_BYTES {
        return Err(refuse(format!(
            "scrypt output {length} bytes is outside the bound ({bound})"
        )));
    }
    let log_n = n.trailing_zeros() as u8;
    let params = scrypt::Params::new(log_n, r, p, length as usize)
        .map_err(|e| refuse(format!("scrypt parameters refused: {e}")))?;
    let mut out = vec![0u8; length as usize];
    scrypt::scrypt(password, salt, &params, &mut out)
        .map_err(|e| refuse(format!("scrypt refused: {e}")))?;
    Ok(out)
}

/// scrypt (RFC 7914) on a worker thread. `n` is N itself (a power of two), as the
/// SDK states it; `length` is the derived key's size in bytes.
#[uniffi::export]
pub async fn scrypt(
    password: Vec<u8>,
    salt: Vec<u8>,
    n: u64,
    r: u32,
    p: u32,
    length: u32,
) -> Result<Vec<u8>, CoreError> {
    run_blocking(move || {
        let password = Zeroizing::new(password);
        scrypt_blocking(&password, &salt, n, r, p, length)
    })
    .await
}
