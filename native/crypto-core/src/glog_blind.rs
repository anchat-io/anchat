//! Ed25519 key blinding and blinded signing, on Tor
//! rend-spec-v3 Appendix A.2 ("Signature scheme with key blinding",
//! https://spec.torproject.org/rend-spec/keyblinding-scheme.html):
//!
//!   h  = the 32-byte blinding parameter, clamped: h[0] &= 248; h[31] &= 63; h[31] |= 64
//!   A' = h·A                                   (the blinded public key)
//!   a' = h·a mod ℓ                             (the blinded secret scalar)
//!   RH' = SHA-512("Derive temporary signing key hash input" ‖ RH)[..32]
//!   sign with (a', RH') as Ed25519 signs with an expanded key: r = H(RH' ‖ M),
//!   R = r·B, S = r + H(R ‖ A' ‖ M)·a' mod ℓ
//!
//! so a blinded signature is an ordinary (strict) Ed25519 signature under A'.
//!
//! What is ours, not Tor's, is only where `h` comes from: Tor hashes
//! `BLIND_STRING ‖ A ‖ s ‖ B ‖ N` with SHA3-256; the group log hashes
//! `"anchat-glog-token-blind-v1" ‖ log_id ‖ u64be(set_gen) ‖ T ‖ r_m` with SHA-512
//! and keeps the first 32 bytes (`glog_token_blind_param`). From `h` on, every
//! step is A.2's, held to Tor's own vectors (`tests/vectors/glog-blind.json`,
//! section `tor`, copied from little-t-tor `src/test/ed25519_vectors.inc`, made by
//! its `ed25519_exts_ref.py`; arti's `tor-llcrypto` `pk/keymanip.rs` test
//! `blinding` uses the same set).
//!
//! A BASE KEY IS PARSED STRICTLY. A public key that is blinded must be a canonical
//! encoding of a point of the prime-order subgroup, not of small order: then `h·A`
//! (the clamped integer, as Tor's reference multiplies) and `(h mod ℓ)·A` are one
//! point, and the blinded secret `h·a mod ℓ` signs for it.

use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::Scalar;
use ed25519_dalek::hazmat::{raw_sign, ExpandedSecretKey};
use ed25519_dalek::VerifyingKey;
use sha2::{Digest, Sha512};
use zeroize::Zeroizing;

use crate::curve::is_canonical_y;
use crate::error::{fixed, CoreError};

/// A.2's string for the blinded nonce prefix.
const RH_BLIND_STRING: &[u8] = b"Derive temporary signing key hash input";
/// The domain of the group log's blinding parameter.
const LABEL_TOKEN_BLIND: &[u8] = b"anchat-glog-token-blind-v1";
/// `log_id` is 32 random bytes.
pub const GLOG_LOG_ID_BYTES: usize = 32;
/// `r_m`, 32 fresh random bytes per member per set.
pub const GLOG_TOKEN_NONCE_BYTES: usize = 32;

/// A.2's clamp of the blinding parameter.
pub(crate) fn clamp(param: &[u8; 32]) -> [u8; 32] {
    let mut h = *param;
    h[0] &= 248;
    h[31] &= 63;
    h[31] |= 64;
    h
}

/// A public key that may be blinded: canonical, on the curve, not of small order,
/// in the prime-order subgroup.
pub(crate) fn parse_base_public(what: &str, bytes: &[u8]) -> Result<EdwardsPoint, CoreError> {
    let enc = fixed::<32>(what, bytes)?;
    let refuse = |why: &str| CoreError::InvalidInput {
        reason: format!("{what}: {why}"),
    };
    if !is_canonical_y(&enc) {
        return Err(refuse("not a canonical encoding"));
    }
    let point = CompressedEdwardsY(enc)
        .decompress()
        .ok_or_else(|| refuse("not a point on the curve"))?;
    if point.is_small_order() {
        return Err(refuse("a point of small order"));
    }
    if !point.is_torsion_free() {
        return Err(refuse("not in the prime-order subgroup"));
    }
    // decompress accepts x = 0 with the sign bit set; those points are (0, ±1),
    // both of small order and refused above, so the encoding is the point's own.
    debug_assert_eq!(point.compress().0, enc);
    Ok(point)
}

/// `A' = h·A`, the clamped integer times the point (Tor's `blindPK`).
pub(crate) fn blind_point(base: &EdwardsPoint, param: &[u8; 32]) -> EdwardsPoint {
    base.mul_clamped(*param)
}

/// `(h·a mod ℓ, SHA-512(RH_BLIND_STRING ‖ RH)[..32])` (Tor's `blindESK`).
pub(crate) fn blind_expanded(esk: &ExpandedSecretKey, param: &[u8; 32]) -> ExpandedSecretKey {
    let h = Zeroizing::new(Scalar::from_bytes_mod_order(clamp(param)));
    let mut digest = Sha512::new();
    digest.update(RH_BLIND_STRING);
    digest.update(esk.hash_prefix);
    let d = Zeroizing::new(<[u8; 64]>::from(digest.finalize()));
    let mut hash_prefix = [0u8; 32];
    hash_prefix.copy_from_slice(&d[..32]);
    ExpandedSecretKey {
        scalar: esk.scalar * *h,
        hash_prefix,
    }
}

/// Sign with an expanded secret, as Ed25519 signs (RFC 8032 §5.1.6 from the
/// expanded key on): the signature verifies under `scalar·B`.
pub(crate) fn sign_expanded(
    esk: &ExpandedSecretKey,
    message: &[u8],
) -> Result<[u8; 64], CoreError> {
    if esk.scalar == Scalar::ZERO {
        // h·a ≡ 0 mod ℓ: a parameter that annihilates the key, probability 2^-252.
        return Err(CoreError::InvalidInput {
            reason: "the blinded key is the identity".into(),
        });
    }
    let public = VerifyingKey::from(esk);
    Ok(raw_sign::<Sha512>(esk, message, &public).to_bytes())
}

/// The RFC 8032 expansion of a 32-byte Ed25519 seed (scalar, nonce prefix).
pub(crate) fn expand_seed(seed: &[u8; 32]) -> ExpandedSecretKey {
    ExpandedSecretKey::from(seed)
}

fn blinded_signature(seed: &[u8], param: &[u8; 32], message: &[u8]) -> Result<Vec<u8>, CoreError> {
    let seed = Zeroizing::new(fixed::<32>("ed25519 seed", seed)?);
    let base = expand_seed(&seed);
    let blinded = blind_expanded(&base, param);
    Ok(sign_expanded(&blinded, message)?.to_vec())
}

/// A.2: blind an Ed25519 public key with a 32-byte parameter `h` (clamped here).
/// Refuses (`InvalidInput`) a key that is not canonical, not on the curve, of small
/// order, or outside the prime-order subgroup.
#[uniffi::export]
pub fn ed25519_blind_public_key(public_key: Vec<u8>, param: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let base = parse_base_public("ed25519 public key", &public_key)?;
    let param = fixed::<32>("blinding parameter", &param)?;
    Ok(blind_point(&base, &param).compress().0.to_vec())
}

/// A.2: sign `message` with the blinding of a seed's key by `h`. The signature
/// verifies (strictly) under `ed25519_blind_public_key(public(seed), h)`. The
/// blinded secret exists only inside the core, for the length of the call.
#[uniffi::export]
pub fn ed25519_blind_sign(
    seed: Vec<u8>,
    param: Vec<u8>,
    message: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let seed = Zeroizing::new(seed);
    let param = fixed::<32>("blinding parameter", &param)?;
    blinded_signature(&seed, &param, &message)
}

fn token_param(
    log_id: &[u8],
    set_gen: u64,
    token_base: &[u8; 32],
    r_m: &[u8],
) -> Result<[u8; 32], CoreError> {
    let log_id = fixed::<GLOG_LOG_ID_BYTES>("log_id", log_id)?;
    let r_m = Zeroizing::new(fixed::<GLOG_TOKEN_NONCE_BYTES>("r_m", r_m)?);
    let mut d = Sha512::new();
    d.update(LABEL_TOKEN_BLIND);
    d.update(log_id);
    d.update(set_gen.to_be_bytes());
    d.update(token_base);
    d.update(*r_m);
    let full = d.finalize();
    let mut h = [0u8; 32];
    h.copy_from_slice(&full[..32]);
    Ok(h)
}

/// The group log's blinding parameter for a member's token:
/// `SHA-512("anchat-glog-token-blind-v1" ‖ log_id ‖ u64be(set_gen) ‖ T ‖ r_m)[..32]`,
/// BEFORE A.2's clamp (the blinding functions clamp it). `T` is the token base's
/// public key and is parsed strictly (`InvalidInput` otherwise); `log_id` and `r_m`
/// are 32 bytes each.
#[uniffi::export]
pub fn glog_token_blind_param(
    log_id: Vec<u8>,
    set_gen: u64,
    token_base_public: Vec<u8>,
    r_m: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let t = parse_base_public("token base public key", &token_base_public)?;
    Ok(token_param(&log_id, set_gen, &t.compress().0, &r_m)?.to_vec())
}

/// A member's token for a set: `token_pub = h·T` (what the rekeyer writes into
/// `set.tokens`, holding no secret of the member).
#[uniffi::export]
pub fn glog_token_public(
    token_base_public: Vec<u8>,
    log_id: Vec<u8>,
    set_gen: u64,
    r_m: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let t = parse_base_public("token base public key", &token_base_public)?;
    let h = token_param(&log_id, set_gen, &t.compress().0, &r_m)?;
    Ok(blind_point(&t, &h).compress().0.to_vec())
}

/// Sign `message` with a member's token for a set. `token_base_seed` is the
/// 32-byte seed whose RFC 8032 expansion is the token base `t` (the member's,
/// `glog_member_keys(ms).token_base.seed`, or an invite base the inviter drew).
/// The signature verifies strictly under `glog_token_public(T, …)` and under no
/// other key.
#[uniffi::export]
pub fn glog_token_sign(
    token_base_seed: Vec<u8>,
    log_id: Vec<u8>,
    set_gen: u64,
    r_m: Vec<u8>,
    message: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let seed = Zeroizing::new(fixed::<32>("token base seed", &token_base_seed)?);
    let base = expand_seed(&seed);
    let t = VerifyingKey::from(&base).to_bytes();
    let h = token_param(&log_id, set_gen, &t, &r_m)?;
    let blinded = blind_expanded(&base, &h);
    Ok(sign_expanded(&blinded, &message)?.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::curve::{ed25519_public_key, verify_strict};
    use curve25519_dalek::constants::{ED25519_BASEPOINT_POINT, EIGHT_TORSION};

    // Tor's own vectors (rend-spec-v3 A.2) are run through the public surface in
    // tests/glog_vectors.rs, against tests/vectors/glog-blind.json.

    #[test]
    fn the_clamp_is_a2s() {
        let c = clamp(&[0xff; 32]);
        assert_eq!(c[0], 0xf8);
        assert_eq!(c[31], 0x7f);
        assert_eq!(clamp(&[0u8; 32])[31], 0x40);
    }

    #[test]
    fn a_base_key_that_is_not_strict_is_refused() {
        // Small order: the identity (y = 1) and the point of order 2 (y = -1).
        let mut identity = [0u8; 32];
        identity[0] = 1;
        let order2 = EIGHT_TORSION[4].compress().0;
        // Non-canonical: y = p (≡ 0) spelled unreduced.
        let mut noncanon = [0xffu8; 32];
        noncanon[0] = 0xed;
        noncanon[31] = 0x7f;
        // Not in the subgroup: a valid key plus a torsion point.
        let honest = ED25519_BASEPOINT_POINT * Scalar::from(7u64);
        let mixed = (honest + EIGHT_TORSION[1]).compress().0;
        // Not on the curve: y = 2 has no x.
        let mut off = [0u8; 32];
        off[0] = 2;
        for (name, bad) in [
            ("identity", identity),
            ("order 2", order2),
            ("non-canonical", noncanon),
            ("torsion", mixed),
            ("off curve", off),
        ] {
            assert!(
                matches!(
                    ed25519_blind_public_key(bad.to_vec(), vec![1; 32]),
                    Err(CoreError::InvalidInput { .. })
                ),
                "{name}"
            );
            assert!(
                matches!(
                    glog_token_public(bad.to_vec(), vec![0; 32], 1, vec![2; 32]),
                    Err(CoreError::InvalidInput { .. })
                ),
                "{name}"
            );
        }
        assert!(ed25519_blind_public_key(honest.compress().0.to_vec(), vec![1; 32]).is_ok());
    }

    #[test]
    fn a_token_signature_verifies_under_the_token_and_not_the_base() {
        let seed = [9u8; 32];
        let t = ed25519_public_key(seed.to_vec()).unwrap();
        let (log, r) = (vec![0xab; 32], vec![0xcd; 32]);
        let token = glog_token_public(t.clone(), log.clone(), 3, r.clone()).unwrap();
        let sig = glog_token_sign(seed.to_vec(), log.clone(), 3, r.clone(), b"m".to_vec()).unwrap();
        assert!(verify_strict(&sig, b"m", &token));
        assert!(!verify_strict(&sig, b"m", &t), "not under the base");
        assert!(!verify_strict(&sig, b"m2", &token), "not another message");
        // Another set, another r_m, another log: another token, which the
        // signature does not verify under.
        for other in [
            glog_token_public(t.clone(), log.clone(), 4, r.clone()).unwrap(),
            glog_token_public(t.clone(), log.clone(), 3, vec![0xce; 32]).unwrap(),
            glog_token_public(t.clone(), vec![0xac; 32], 3, r.clone()).unwrap(),
        ] {
            assert_ne!(other, token);
            assert!(!verify_strict(&sig, b"m", &other));
        }
    }

    #[test]
    fn the_token_param_is_the_hash_it_says() {
        let seed = [9u8; 32];
        let t = ed25519_public_key(seed.to_vec()).unwrap();
        let p = glog_token_blind_param(vec![1; 32], 0x0102030405060708, t.clone(), vec![2; 32])
            .unwrap();
        let mut d = Sha512::new();
        d.update(b"anchat-glog-token-blind-v1");
        d.update([1u8; 32]);
        d.update([1u8, 2, 3, 4, 5, 6, 7, 8]);
        d.update(&t);
        d.update([2u8; 32]);
        assert_eq!(p[..], d.finalize()[..32]);
        // The token is A.2 under that parameter.
        assert_eq!(
            glog_token_public(t.clone(), vec![1; 32], 0x0102030405060708, vec![2; 32]).unwrap(),
            ed25519_blind_public_key(t, p).unwrap()
        );
    }

    #[test]
    fn wrong_lengths_are_named() {
        let t = ed25519_public_key(vec![9; 32]).unwrap();
        assert!(matches!(
            glog_token_public(t.clone(), vec![0; 31], 1, vec![0; 32]),
            Err(CoreError::InvalidLength {
                expected: 32,
                got: 31,
                ..
            })
        ));
        assert!(matches!(
            glog_token_sign(vec![9; 32], vec![0; 32], 1, vec![0; 33], vec![]),
            Err(CoreError::InvalidLength {
                expected: 32,
                got: 33,
                ..
            })
        ));
        assert!(matches!(
            ed25519_blind_sign(vec![9; 32], vec![0; 16], vec![]),
            Err(CoreError::InvalidLength { .. })
        ));
    }
}
