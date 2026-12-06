//! The group log's key derivations: pure,
//! deterministic, vectored (`tests/vectors/glog-derive.json`).
//!
//! Every key is HKDF-SHA256 with no salt, the root secret as input and the
//! label as `info`, as the account identity is derived from the seed
//! (`accountIdentity.ts`). A per-log key appends the 32-byte `log_id` to its
//! label (`label ‖ log_id`: the label is fixed and `log_id` is fixed-width, so the
//! concatenation is unambiguous). From the output:
//!
//! - a HYBRID key takes 96 bytes: the X25519 secret (the first 32) and the
//!   64-byte FIPS 203 seed `d ‖ z` (the next 64) of `mlkem768_keygen`;
//! - an X25519 key takes 32 bytes, its secret;
//! - an Ed25519 key takes 32 bytes, its seed. The token base `t` is that seed's
//!   RFC 8032 expansion (scalar and nonce prefix), which `glog_token_sign` makes
//!   inside the core.
//!
//! From a member secret `ms` (32 bytes per member per group): `wrap_kem`
//! (hybrid, receives wraps), `box_x` (X25519, receives door boxes), the token base.
//! From the recovery seed `R_seed` and a `log_id`: `owner_sign` (Ed25519)
//! and `owner_kem` (hybrid). From `R_seed` alone: `index_kem` (hybrid),
//! `index_sign` (Ed25519), `rejoin_kem` (hybrid).
//!
//! WHAT CROSSES INTO JS. Each derivation answers its keys in the form the app
//! already keeps keys in (the delivery key's X25519 secret and ML-KEM seed,
//! `deliveryKey.ts`; an Ed25519 seed), beside their publics: the device stores the
//! index and rejoin keys between the two moments of a recovery, and opens
//! wraps and boxes with `open_with_key_*`. The root secret it is handed is the
//! caller's already; every intermediate here is zeroized.

use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::curve::x25519_public_array;
use crate::error::{fixed, CoreError};
use crate::glog_blind::GLOG_LOG_ID_BYTES;
use crate::mlkem::{keygen_array, MLKEM768_SEED_BYTES};

const LABEL_MS_WRAP: &[u8] = b"anchat-glog-ms-wrap-v1";
const LABEL_MS_BOX: &[u8] = b"anchat-glog-ms-box-v1";
const LABEL_MS_TOKEN: &[u8] = b"anchat-glog-ms-token-v1";
const LABEL_OWNER_SIGN: &[u8] = b"anchat-glog-owner-sign-v1";
const LABEL_OWNER_KEM: &[u8] = b"anchat-glog-owner-kem-v1";
const LABEL_INDEX_KEM: &[u8] = b"anchat-glog-index-kem-v1";
const LABEL_INDEX_SIGN: &[u8] = b"anchat-glog-index-sign-v1";
const LABEL_REJOIN: &[u8] = b"anchat-glog-rejoin-v1";

/// A hybrid X25519 + ML-KEM-768 key: secrets in the stored form, and publics.
#[derive(uniffi::Record)]
pub struct GlogHybridKey {
    pub x25519_secret: Vec<u8>,
    pub x25519_public: Vec<u8>,
    /// The 64-byte FIPS 203 seed `d ‖ z`, never the expanded key.
    pub mlkem_seed: Vec<u8>,
    pub mlkem_public: Vec<u8>,
}

#[derive(uniffi::Record)]
pub struct GlogX25519Key {
    pub secret: Vec<u8>,
    pub public: Vec<u8>,
}

/// An Ed25519 key as its 32-byte seed and public key.
#[derive(uniffi::Record)]
pub struct GlogSigningKey {
    pub seed: Vec<u8>,
    pub public: Vec<u8>,
}

/// What a member derives from `ms`.
#[derive(uniffi::Record)]
pub struct GlogMemberKeys {
    pub wrap_kem: GlogHybridKey,
    pub box_x: GlogX25519Key,
    /// The token base `t`: its seed (expanded per RFC 8032 inside the core) and `T`.
    pub token_base: GlogSigningKey,
}

/// The owner's keys of one log, from `R_seed`.
#[derive(uniffi::Record)]
pub struct GlogOwnerKeys {
    pub owner_sign: GlogSigningKey,
    pub owner_kem: GlogHybridKey,
}

/// The account's group index and rejoin keys, from `R_seed`.
#[derive(uniffi::Record)]
pub struct GlogRecoveryKeys {
    pub index_kem: GlogHybridKey,
    pub index_sign: GlogSigningKey,
    pub rejoin_kem: GlogHybridKey,
}

fn expand<const N: usize>(root: &[u8; 32], info: &[&[u8]]) -> Zeroizing<[u8; N]> {
    let info: Vec<u8> = info.concat();
    let mut out = Zeroizing::new([0u8; N]);
    Hkdf::<Sha256>::new(None, root)
        .expand(&info, &mut *out)
        .expect("at most 96 bytes is within 255 * 32");
    out
}

fn hybrid(root: &[u8; 32], info: &[&[u8]]) -> GlogHybridKey {
    let okm = expand::<96>(root, info);
    let x: Zeroizing<[u8; 32]> = Zeroizing::new(okm[..32].try_into().expect("32 bytes"));
    let m: Zeroizing<[u8; MLKEM768_SEED_BYTES]> =
        Zeroizing::new(okm[32..].try_into().expect("64 bytes"));
    let (pk, _sk) = keygen_array(&m);
    GlogHybridKey {
        x25519_public: x25519_public_array(&x).to_vec(),
        x25519_secret: x.to_vec(),
        mlkem_public: pk.as_slice().to_vec(),
        mlkem_seed: m.to_vec(),
    }
}

fn x25519(root: &[u8; 32], info: &[&[u8]]) -> GlogX25519Key {
    let x = expand::<32>(root, info);
    GlogX25519Key {
        public: x25519_public_array(&x).to_vec(),
        secret: x.to_vec(),
    }
}

fn signing(root: &[u8; 32], info: &[&[u8]]) -> GlogSigningKey {
    let seed = expand::<32>(root, info);
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes()
        .to_vec();
    GlogSigningKey {
        seed: seed.to_vec(),
        public,
    }
}

/// The member keys of one member secret `ms` (32 bytes).
#[uniffi::export]
pub fn glog_member_keys(member_secret: Vec<u8>) -> Result<GlogMemberKeys, CoreError> {
    let ms = Zeroizing::new(member_secret);
    let ms = Zeroizing::new(fixed::<32>("member secret", &ms)?);
    Ok(GlogMemberKeys {
        wrap_kem: hybrid(&ms, &[LABEL_MS_WRAP]),
        box_x: x25519(&ms, &[LABEL_MS_BOX]),
        token_base: signing(&ms, &[LABEL_MS_TOKEN]),
    })
}

/// The owner keys of one log, from the 32-byte recovery seed and the 32-byte `log_id`.
#[uniffi::export]
pub fn glog_owner_keys(
    recovery_seed: Vec<u8>,
    log_id: Vec<u8>,
) -> Result<GlogOwnerKeys, CoreError> {
    let r = Zeroizing::new(recovery_seed);
    let r = Zeroizing::new(fixed::<32>("recovery seed", &r)?);
    let log_id = fixed::<GLOG_LOG_ID_BYTES>("log_id", &log_id)?;
    Ok(GlogOwnerKeys {
        owner_sign: signing(&r, &[LABEL_OWNER_SIGN, &log_id]),
        owner_kem: hybrid(&r, &[LABEL_OWNER_KEM, &log_id]),
    })
}

/// The group index and rejoin keys, from the 32-byte recovery seed.
#[uniffi::export]
pub fn glog_recovery_keys(recovery_seed: Vec<u8>) -> Result<GlogRecoveryKeys, CoreError> {
    let r = Zeroizing::new(recovery_seed);
    let r = Zeroizing::new(fixed::<32>("recovery seed", &r)?);
    Ok(GlogRecoveryKeys {
        index_kem: hybrid(&r, &[LABEL_INDEX_KEM]),
        index_sign: signing(&r, &[LABEL_INDEX_SIGN]),
        rejoin_kem: hybrid(&r, &[LABEL_REJOIN]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::curve::ed25519_public_key;
    use crate::kdf::hkdf_sha256;
    use crate::mlkem::mlkem768_public_key_from_seed;

    #[test]
    fn each_key_is_the_hkdf_output_it_says() {
        let ms = vec![7u8; 32];
        let k = glog_member_keys(ms.clone()).unwrap();
        let wrap = hkdf_sha256(ms.clone(), vec![], LABEL_MS_WRAP.to_vec(), 96).unwrap();
        assert_eq!(k.wrap_kem.x25519_secret, wrap[..32]);
        assert_eq!(k.wrap_kem.mlkem_seed, wrap[32..]);
        assert_eq!(
            k.wrap_kem.mlkem_public,
            mlkem768_public_key_from_seed(wrap[32..].to_vec()).unwrap()
        );
        let boxk = hkdf_sha256(ms.clone(), vec![], LABEL_MS_BOX.to_vec(), 32).unwrap();
        assert_eq!(k.box_x.secret, boxk);
        let tok = hkdf_sha256(ms.clone(), vec![], LABEL_MS_TOKEN.to_vec(), 32).unwrap();
        assert_eq!(k.token_base.seed, tok);
        assert_eq!(k.token_base.public, ed25519_public_key(tok).unwrap());

        let r = vec![9u8; 32];
        let log = vec![3u8; 32];
        let o = glog_owner_keys(r.clone(), log.clone()).unwrap();
        let mut info = LABEL_OWNER_SIGN.to_vec();
        info.extend_from_slice(&log);
        assert_eq!(
            o.owner_sign.seed,
            hkdf_sha256(r.clone(), vec![], info, 32).unwrap()
        );
        let mut info = LABEL_OWNER_KEM.to_vec();
        info.extend_from_slice(&log);
        assert_eq!(
            o.owner_kem.x25519_secret,
            hkdf_sha256(r.clone(), vec![], info, 96).unwrap()[..32]
        );
    }

    #[test]
    fn the_owner_keys_are_per_log_and_the_roots_are_separated() {
        let r = vec![9u8; 32];
        let a = glog_owner_keys(r.clone(), vec![1; 32]).unwrap();
        let b = glog_owner_keys(r.clone(), vec![2; 32]).unwrap();
        assert_ne!(a.owner_sign.public, b.owner_sign.public);
        assert_ne!(a.owner_kem.mlkem_public, b.owner_kem.mlkem_public);
        let rk = glog_recovery_keys(r.clone()).unwrap();
        let all = [
            &rk.index_kem.x25519_public,
            &rk.rejoin_kem.x25519_public,
            &a.owner_kem.x25519_public,
        ];
        assert_ne!(all[0], all[1]);
        assert_ne!(all[0], all[2]);
        assert_ne!(rk.index_sign.public, a.owner_sign.public);
        // R itself (an Ed25519 key of the same seed) is none of them.
        let r_pub = ed25519_public_key(r).unwrap();
        assert_ne!(r_pub, rk.index_sign.public);
        assert_ne!(r_pub, a.owner_sign.public);
    }

    #[test]
    fn wrong_lengths_are_named() {
        assert!(matches!(
            glog_member_keys(vec![0; 31]),
            Err(CoreError::InvalidLength { .. })
        ));
        assert!(matches!(
            glog_owner_keys(vec![0; 32], vec![0; 16]),
            Err(CoreError::InvalidLength { .. })
        ));
        assert!(matches!(
            glog_recovery_keys(vec![0; 33]),
            Err(CoreError::InvalidLength { .. })
        ));
    }
}
