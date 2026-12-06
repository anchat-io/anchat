//! The App Lock PIN's point for the Secure Enclave (iOS).
//!
//! The PIN check is bound to a key that never leaves the phone's secure hardware
//! (`src/features/auth/appLock/pinHardware.ts`). On Android that key is an HMAC
//! key in the Keystore. The Secure Enclave has no HMAC; what it has is P-256
//! ECDH, which is deterministic: `ECDH(sk_se, s·G)` is the same 32 bytes every
//! time for the same `s`. So the PIN's Argon2id output `k` becomes a scalar `s`
//! here, the point `s·G` is handed to the enclave, and the enclave's answer is
//! the input of the tag. Without that enclave key the tag cannot be recomputed,
//! so a copied PIN record is no use off this phone, however few PINs there are.
//!
//! `s = hash_to_field(k, DST = "anchat-pin-scalar-v1")` over the group order n:
//! RFC 9380 §5 with `expand_message_xmd` / SHA-256, 48 bytes reduced mod n
//! (the bias is 2^-128). Zero is refused by name, never mapped to something
//! else: it is a point at infinity, which no ECDH may be asked for.
//!
//! Crate: RustCrypto `p256` (`hash2curve`), the same one that verifies the device
//! keys' signatures.

use p256::elliptic_curve::hash2curve::{ExpandMsgXmd, GroupDigest};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::elliptic_curve::PrimeField;
use p256::{NistP256, NonZeroScalar, PublicKey, Scalar};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};

/// The domain label of the PIN scalar. Changing it changes every tag: a new
/// label is a new record version, never an edit of this one.
pub const PIN_SCALAR_DST: &[u8] = b"anchat-pin-scalar-v1";

/// The one refusal of a zero scalar, for the PIN's scalar and for a point's
/// alike, so the refusal the tests reach (`p256_public_point` of zero) is the
/// same code that guards `pin_scalar`.
fn non_zero(scalar: Scalar) -> Result<NonZeroScalar, CoreError> {
    let scalar: Option<NonZeroScalar> = NonZeroScalar::new(scalar).into();
    scalar.ok_or_else(|| CoreError::InvalidInput {
        reason: "the P-256 scalar is zero".into(),
    })
}

/// The PIN's P-256 scalar (32 bytes, big-endian) from its 32-byte Argon2id key.
/// Refuses a zero scalar.
#[uniffi::export]
pub fn pin_scalar(pin_key: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let pin_key = Zeroizing::new(fixed::<32>("PIN key", &pin_key)?);
    let scalar =
        NistP256::hash_to_scalar::<ExpandMsgXmd<Sha256>>(&[&pin_key[..]], &[PIN_SCALAR_DST])
            .map_err(|_| CoreError::Internal {
                reason: "hash_to_scalar refused a 32-byte message".into(),
            })?;
    Ok(non_zero(scalar)?.to_bytes().to_vec())
}

/// `s·G` as SEC1 uncompressed (65 bytes, `0x04 ‖ X ‖ Y`), the encoding
/// `SecKeyCreateWithData` takes. Refuses zero and a value not below the group
/// order: neither is a scalar of this curve.
#[uniffi::export]
pub fn p256_public_point(scalar: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let bytes = Zeroizing::new(fixed::<32>("P-256 scalar", &scalar)?);
    let scalar: Option<Scalar> = Scalar::from_repr((*bytes).into()).into();
    let scalar = scalar.ok_or_else(|| CoreError::InvalidInput {
        reason: "the P-256 scalar is not below the group order".into(),
    })?;
    let point = PublicKey::from_secret_scalar(&non_zero(scalar)?).to_encoded_point(false);
    Ok(point.as_bytes().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    const N: &str = "ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551";

    fn h(s: &str) -> Vec<u8> {
        (0..s.len() / 2)
            .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn zero_is_refused_by_name() {
        let err = p256_public_point(vec![0; 32]).unwrap_err();
        assert!(matches!(err, CoreError::InvalidInput { ref reason } if reason.contains("zero")));
    }

    #[test]
    fn the_order_and_past_it_are_refused() {
        assert!(p256_public_point(h(N)).is_err());
        assert!(p256_public_point(vec![0xff; 32]).is_err());
    }

    #[test]
    fn one_is_the_generator() {
        let mut one = vec![0u8; 32];
        one[31] = 1;
        let g = p256_public_point(one).unwrap();
        assert_eq!(g.len(), 65);
        assert_eq!(g[0], 0x04);
        assert_eq!(
            &g[1..33],
            &h("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296")[..]
        );
    }

    #[test]
    fn wrong_lengths_are_refused() {
        assert!(pin_scalar(vec![0; 31]).is_err());
        assert!(p256_public_point(vec![1; 33]).is_err());
    }
}
