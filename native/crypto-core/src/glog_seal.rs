//! `seal_to_key` / `open_with_key`: a seal to one public key that names nothing.
//!
//!
//! The group log's wraps, door boxes, owner wraps, index entries and rejoin boxes
//! are each a plaintext sealed to ONE recipient key and left where everyone can
//! read it. A reader finds its own by trying: so the seal carries no key id, no
//! mailbox, no kind and no hint, and a box that is not for the key tried answers
//! "not mine" (`SealOpening::NotMine`), never an error that reads as damage.
//!
//! THE WIRE
//!
//!   hybrid:  suite(1) ‖ eph_x25519_pub(32) ‖ mlkem_ct(1088) ‖ secretbox(key, 0^24, P)
//!   x25519:  suite(1) ‖ eph_x25519_pub(32) ‖                  secretbox(key, 0^24, P)
//!
//! `P = u32be(len(data)) ‖ data ‖ zeros`, as long as makes the whole seal exactly
//! the class the caller names: one valid seal length per class, one encoding per
//! plaintext (the opener refuses another, by name). The suite is the registry's
//! (`cipherSuite.ts`): 1, X25519 + ML-KEM-768 + XSalsa20-Poly1305 + HKDF-SHA-256.
//! The form is not on the wire; the opener knows it from the key it holds, and the
//! key derivation's framing keeps the two forms apart (below).
//!
//! THE KEY, the deposit seal's construction (`deposit.ts` `depositKey`,
//! `deposit.rs`): the shared secrets length-framed into the HKDF input, the whole
//! context length-framed into its `info`, no salt:
//!
//!   ikm  = canonical(x25519_ss [, mlkem_ss])
//!   info = canonical(label, context, suite, eph_pub [, mlkem_ct], recipient_x25519_pub
//!                    [, recipient_mlkem_pub])
//!   key  = HKDF-SHA256(ikm, info, 32)
//!
//! Every seal has its own ephemeral X25519 key and (hybrid) its own encapsulation,
//! so its own key: the nonce is zero. A hybrid `info` and an X25519 `info` cannot
//! coincide: their fifth frame is 1088 bytes in one and 32 in the other.
//!
//! THE DERANDOMISED FORM. Given a 32-byte `seed`, the encapsulation randomness is
//! not drawn but derived, so every holder of the seed recomputes the same seal
//! (the wrap every admin rebuilds; the owner wrap):
//!
//!   eph_x25519_secret = HKDF-SHA256(seed, canonical(LABEL_DERAND_X25519, label, context,
//!                                                    class, SHA-256(data)), 32)
//!   mlkem_m           = HKDF-SHA256(seed, canonical(LABEL_DERAND_MLKEM,  label, context,
//!                                                    class, SHA-256(data)), 32)
//!
//! The plaintext's hash is in the DERIVATION of the randomness, never in the key's
//! `info`: the recipient, who does not know the plaintext, derives the key from the
//! ciphertext alone, and a seed reused with another plaintext gives another
//! ephemeral and so another key. The class is there too: the same seed and data
//! padded to two classes would otherwise reuse one key and nonce on two plaintexts.

use crypto_secretbox::aead::{generic_array::GenericArray, Aead, KeyInit};
use crypto_secretbox::XSalsa20Poly1305;
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::curve::{x25519_public_array, X25519_KEY_BYTES};
use crate::deposit::{canonical, Field};
use crate::error::{fixed, CoreError};
use crate::mlkem::{
    encapsulate_for_seal, keygen_array, public_key as mlkem_public_key, MLKEM768_CIPHERTEXT_BYTES,
    MLKEM768_PUBLIC_KEY_BYTES, MLKEM768_SEED_BYTES,
};
use crate::rng;
use crate::symmetric::{SECRETBOX_NONCE_BYTES, SECRETBOX_TAG_BYTES};

/// The suite every seal is written under (`CURRENT_SUITE`, `cipherSuite.ts`).
pub const SEAL_SUITE: u8 = 1;
/// `suite ‖ eph_pub ‖ mlkem_ct`.
pub const SEAL_HEADER_BYTES_HYBRID: usize = 1 + X25519_KEY_BYTES + MLKEM768_CIPHERTEXT_BYTES;
/// `suite ‖ eph_pub`.
pub const SEAL_HEADER_BYTES_X25519: usize = 1 + X25519_KEY_BYTES;
/// The length prefix inside the box.
const LENGTH_PREFIX_BYTES: usize = 4;
/// The largest class this core seals or opens. The log's sealed objects are KiBs
/// (a wrap about 1.3 KiB, a box 0.5 KiB, an index entry 1.2 KiB); the bound keeps
/// a caller, or bytes from the network, from asking for an allocation of
/// gigabytes. Not a design number: a ceiling for this core.
pub const SEAL_MAX_CLASS_BYTES: u32 = 1 << 20;

const LABEL_DERAND_X25519: &str = "anchat-seal-derand-x25519-v1";
const LABEL_DERAND_MLKEM: &str = "anchat-seal-derand-mlkem-v1";
const ZERO_NONCE: [u8; SECRETBOX_NONCE_BYTES] = [0u8; SECRETBOX_NONCE_BYTES];

/// What an open answers when nothing is wrong with the bytes: the plaintext, or
/// "this seal is not for the key I tried". A box sealed to another key and a box
/// altered in flight are the same fact to a key that cannot open either (the tag
/// does not verify), and neither is an error: a reader tries many.
#[derive(Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SealOpening {
    Opened { plaintext: Vec<u8> },
    NotMine,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Form {
    Hybrid,
    X25519,
}

impl Form {
    fn header(self) -> usize {
        match self {
            Form::Hybrid => SEAL_HEADER_BYTES_HYBRID,
            Form::X25519 => SEAL_HEADER_BYTES_X25519,
        }
    }
}

/// The data a seal of `class_bytes` holds in this form.
fn capacity(form: Form, class_bytes: u32) -> Result<usize, CoreError> {
    if class_bytes > SEAL_MAX_CLASS_BYTES {
        return Err(CoreError::InvalidInput {
            reason: format!("a seal class of {class_bytes} bytes is past {SEAL_MAX_CLASS_BYTES}"),
        });
    }
    let overhead = form.header() + SECRETBOX_TAG_BYTES + LENGTH_PREFIX_BYTES;
    (class_bytes as usize)
        .checked_sub(overhead)
        .ok_or_else(|| CoreError::InvalidInput {
            reason: format!(
                "a seal class of {class_bytes} bytes is smaller than its {overhead}-byte overhead"
            ),
        })
}

/// An X25519 public key as this format writes it: the top bit clear and
/// u < 2^255 - 19. RFC 7748 asks a receiver to mask the top bit; a key we parse is
/// one of ours, so another spelling of the same u is refused, never masked.
fn x25519_public_canonical(u: &[u8; 32]) -> bool {
    if u[31] & 0x80 != 0 {
        return false;
    }
    // p = 2^255 - 19, little endian: ed ff .. ff 7f.
    if u[31] != 0x7f || u[1..31].iter().any(|b| *b != 0xff) {
        return true;
    }
    u[0] < 0xed
}

fn is_zero(b: &[u8]) -> bool {
    b.iter().fold(0u8, |a, x| a | x) == 0
}

/// The encapsulation randomness of the derandomised form.
fn derive_randomness(
    out_label: &str,
    seed: &[u8; 32],
    label: &[u8],
    context: &[u8],
    class_bytes: u32,
    data_hash: &[u8],
) -> Zeroizing<[u8; 32]> {
    let info = canonical(&[
        Field::Str(out_label),
        Field::Bytes(label),
        Field::Bytes(context),
        Field::Num(class_bytes as u64),
        Field::Bytes(data_hash),
    ]);
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, seed)
        .expand(&info, &mut *out)
        .expect("32 bytes is within 255 * 32");
    out
}

/// The seal key: the deposit seal's KDF over this seal's context.
#[allow(clippy::too_many_arguments)]
fn seal_key(
    label: &[u8],
    context: &[u8],
    suite: u8,
    eph_pub: &[u8],
    mlkem_ct: Option<&[u8]>,
    recipient_x: &[u8],
    recipient_m: Option<&[u8]>,
    x_ss: &[u8],
    m_ss: Option<&[u8]>,
) -> Zeroizing<[u8; 32]> {
    let mut info_fields = vec![
        Field::Bytes(label),
        Field::Bytes(context),
        Field::Num(suite as u64),
        Field::Bytes(eph_pub),
    ];
    if let Some(ct) = mlkem_ct {
        info_fields.push(Field::Bytes(ct));
    }
    info_fields.push(Field::Bytes(recipient_x));
    if let Some(m) = recipient_m {
        info_fields.push(Field::Bytes(m));
    }
    let info = canonical(&info_fields);
    let mut ikm_fields = vec![Field::Bytes(x_ss)];
    if let Some(m) = m_ss {
        ikm_fields.push(Field::Bytes(m));
    }
    let ikm = Zeroizing::new(canonical(&ikm_fields));
    let mut key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, &ikm)
        .expand(&info, &mut *key)
        .expect("32 bytes is within 255 * 32");
    key
}

#[allow(clippy::too_many_arguments)]
fn seal(
    form: Form,
    label: &[u8],
    context: &[u8],
    recipient_x: &[u8],
    recipient_m: Option<&[u8]>,
    plaintext: &[u8],
    class_bytes: u32,
    seed: Option<&[u8]>,
) -> Result<Vec<u8>, CoreError> {
    let cap = capacity(form, class_bytes)?;
    if plaintext.len() > cap {
        return Err(CoreError::PlaintextTooLarge {
            length: plaintext.len().min(u32::MAX as usize) as u32,
            capacity: cap as u32,
        });
    }
    let x_pub = fixed::<32>("recipient x25519 public key", recipient_x)?;
    if !x25519_public_canonical(&x_pub) {
        return Err(CoreError::InvalidInput {
            reason: "recipient x25519 public key is not a canonical encoding".into(),
        });
    }
    let m_pk = match (form, recipient_m) {
        (Form::Hybrid, Some(m)) => Some(mlkem_public_key(m)?),
        (Form::X25519, None) => None,
        _ => unreachable!("each form's export passes its own keys"),
    };

    // The encapsulation randomness: derived from the seed, or drawn.
    let (eph_secret, m) = match seed {
        Some(seed) => {
            let seed = Zeroizing::new(fixed::<32>("seal seed", seed)?);
            let data_hash = Sha256::digest(plaintext);
            let eph = derive_randomness(
                LABEL_DERAND_X25519,
                &seed,
                label,
                context,
                class_bytes,
                &data_hash,
            );
            let m = match form {
                Form::Hybrid => Some(derive_randomness(
                    LABEL_DERAND_MLKEM,
                    &seed,
                    label,
                    context,
                    class_bytes,
                    &data_hash,
                )),
                Form::X25519 => None,
            };
            (eph, m)
        }
        None => {
            rng::require_healthy()?;
            let eph = Zeroizing::new(rng::random_array::<32>()?);
            let m = match form {
                Form::Hybrid => Some(Zeroizing::new(rng::random_array::<32>()?)),
                Form::X25519 => None,
            };
            (eph, m)
        }
    };

    let eph_pub = x25519_public_array(&eph_secret);
    let x_ss = Zeroizing::new(x25519_dalek::x25519(*eph_secret, x_pub));
    // A low-order recipient key nulls the classical half for every ephemeral.
    if is_zero(&*x_ss) {
        return Err(CoreError::InvalidInput {
            reason: "recipient x25519 public key is of low order".into(),
        });
    }
    let encaps = match (&m_pk, &m) {
        (Some(pk), Some(m)) => Some(encapsulate_for_seal(pk, m)),
        _ => None,
    };
    let key = seal_key(
        label,
        context,
        SEAL_SUITE,
        &eph_pub,
        encaps.as_ref().map(|(ct, _)| &ct.as_slice()[..]),
        &x_pub,
        recipient_m,
        &*x_ss,
        encaps.as_ref().map(|(_, ss)| ss.as_slice()),
    );

    let mut padded = Zeroizing::new(vec![0u8; LENGTH_PREFIX_BYTES + cap]);
    padded[..LENGTH_PREFIX_BYTES].copy_from_slice(&(plaintext.len() as u32).to_be_bytes());
    padded[LENGTH_PREFIX_BYTES..LENGTH_PREFIX_BYTES + plaintext.len()].copy_from_slice(plaintext);
    let boxed = XSalsa20Poly1305::new(GenericArray::from_slice(&*key))
        .encrypt(GenericArray::from_slice(&ZERO_NONCE), padded.as_slice())
        .map_err(|_| CoreError::Internal {
            reason: "secretbox refused to seal".into(),
        })?;

    let mut out = Vec::with_capacity(class_bytes as usize);
    out.push(SEAL_SUITE);
    out.extend_from_slice(&eph_pub);
    if let Some((ct, _)) = &encaps {
        out.extend_from_slice(ct.as_slice());
    }
    out.extend_from_slice(&boxed);
    if out.len() != class_bytes as usize {
        return Err(CoreError::Internal {
            reason: format!("sealed {} bytes, not the class {class_bytes}", out.len()),
        });
    }
    Ok(out)
}

fn malformed(reason: &str) -> CoreError {
    CoreError::SealMalformed {
        reason: reason.into(),
    }
}

/// The recipient's secrets, held zeroizing, with the publics recomputed from them.
struct OpenKey {
    x_secret: Zeroizing<[u8; 32]>,
    mlkem_seed: Option<Zeroizing<[u8; MLKEM768_SEED_BYTES]>>,
}

fn open(
    form: Form,
    label: &[u8],
    context: &[u8],
    key: OpenKey,
    sealed: &[u8],
) -> Result<SealOpening, CoreError> {
    let header = form.header();
    if sealed.len() < header + SECRETBOX_TAG_BYTES + LENGTH_PREFIX_BYTES {
        return Err(malformed("shorter than a header, a tag and a length"));
    }
    if sealed.len() > SEAL_MAX_CLASS_BYTES as usize {
        return Err(malformed("longer than the largest class this core opens"));
    }
    match sealed[0] {
        0 => return Err(CoreError::MissingSuite),
        SEAL_SUITE => {}
        suite => return Err(CoreError::SuiteUnsupported { suite }),
    }
    let eph_pub: [u8; 32] = sealed[1..33].try_into().expect("32 bytes of the header");
    if !x25519_public_canonical(&eph_pub) {
        return Err(malformed("the ephemeral key is not a canonical encoding"));
    }
    let x_ss = Zeroizing::new(x25519_dalek::x25519(*key.x_secret, eph_pub));
    if is_zero(&*x_ss) {
        return Err(malformed("the ephemeral key is of low order"));
    }
    let x_pub = x25519_public_array(&key.x_secret);

    let (mlkem_ct, m_pub, m_ss) = match (form, &key.mlkem_seed) {
        (Form::Hybrid, Some(seed)) => {
            let ct_bytes = &sealed[33..header];
            let ct_arr: [u8; MLKEM768_CIPHERTEXT_BYTES] =
                ct_bytes.try_into().expect("the header's own width");
            let (pk, sk) = keygen_array(seed);
            // FIPS 203 implicit rejection: a ciphertext for another key yields a
            // pseudorandom secret, and the tag below then does not verify.
            let ss = Zeroizing::new(libcrux_ml_kem::mlkem768::decapsulate(
                &sk,
                &libcrux_ml_kem::mlkem768::MlKem768Ciphertext::from(ct_arr),
            ));
            (Some(ct_bytes), Some(pk), Some(ss))
        }
        (Form::X25519, None) => (None, None, None),
        _ => unreachable!("each form's export passes its own keys"),
    };

    let seal_key = seal_key(
        label,
        context,
        sealed[0],
        &eph_pub,
        mlkem_ct,
        &x_pub,
        m_pub.as_ref().map(|p| &p.as_slice()[..]),
        &*x_ss,
        m_ss.as_ref().map(|s| s.as_slice()),
    );
    let padded = match XSalsa20Poly1305::new(GenericArray::from_slice(&*seal_key))
        .decrypt(GenericArray::from_slice(&ZERO_NONCE), &sealed[header..])
    {
        Ok(p) => Zeroizing::new(p),
        Err(_) => return Ok(SealOpening::NotMine),
    };
    // The box opened: what is inside is the sealer's, and a pad that is not the
    // one encoding of its data is the sealer's fault, named, never "not mine".
    let length = u32::from_be_bytes(padded[..4].try_into().expect("four bytes")) as usize;
    if length > padded.len() - LENGTH_PREFIX_BYTES {
        return Err(malformed("pad-length: the length runs past the box"));
    }
    if !is_zero(&padded[LENGTH_PREFIX_BYTES + length..]) {
        return Err(malformed(
            "pad-not-zero: the pad holds a byte that is not zero",
        ));
    }
    Ok(SealOpening::Opened {
        plaintext: padded[LENGTH_PREFIX_BYTES..LENGTH_PREFIX_BYTES + length].to_vec(),
    })
}

/// Seal `plaintext` to a HYBRID key (X25519 + ML-KEM-768), padded so the seal is
/// exactly `class_bytes`. With `seed` (32 bytes) the seal is derandomised: the
/// same seed, label, context, class and plaintext give the same bytes. Without
/// it the randomness comes from the gated CSPRNG (`RngNotChecked` before the boot
/// check). Refuses a plaintext that does not fit (`PlaintextTooLarge`), a
/// recipient X25519 key that is non-canonical or of low order, and an ML-KEM key
/// that fails the FIPS 203 check (`InvalidInput`).
#[uniffi::export]
pub fn seal_to_key_hybrid(
    label: Vec<u8>,
    context: Vec<u8>,
    recipient_x25519_public: Vec<u8>,
    recipient_mlkem_public: Vec<u8>,
    plaintext: Vec<u8>,
    class_bytes: u32,
    seed: Option<Vec<u8>>,
) -> Result<Vec<u8>, CoreError> {
    let plaintext = Zeroizing::new(plaintext);
    let seed = seed.map(Zeroizing::new);
    if recipient_mlkem_public.len() != MLKEM768_PUBLIC_KEY_BYTES {
        return Err(CoreError::InvalidLength {
            what: "recipient ml-kem public key".into(),
            expected: MLKEM768_PUBLIC_KEY_BYTES as u32,
            got: recipient_mlkem_public.len() as u32,
        });
    }
    seal(
        Form::Hybrid,
        &label,
        &context,
        &recipient_x25519_public,
        Some(&recipient_mlkem_public),
        &plaintext,
        class_bytes,
        seed.as_deref().map(|s| s.as_slice()),
    )
}

/// Seal `plaintext` to an X25519 key alone, as `seal_to_key_hybrid` otherwise.
#[uniffi::export]
pub fn seal_to_key_x25519(
    label: Vec<u8>,
    context: Vec<u8>,
    recipient_x25519_public: Vec<u8>,
    plaintext: Vec<u8>,
    class_bytes: u32,
    seed: Option<Vec<u8>>,
) -> Result<Vec<u8>, CoreError> {
    let plaintext = Zeroizing::new(plaintext);
    let seed = seed.map(Zeroizing::new);
    seal(
        Form::X25519,
        &label,
        &context,
        &recipient_x25519_public,
        None,
        &plaintext,
        class_bytes,
        seed.as_deref().map(|s| s.as_slice()),
    )
}

/// Open a hybrid seal with the recipient's X25519 secret and 64-byte ML-KEM seed
/// (the stored form of every ML-KEM secret in the app). `NotMine` when the box
/// does not open under this key; `SealMalformed`, `MissingSuite` or
/// `SuiteUnsupported` when the bytes are not a seal this build reads.
#[uniffi::export]
pub fn open_with_key_hybrid(
    label: Vec<u8>,
    context: Vec<u8>,
    x25519_secret: Vec<u8>,
    mlkem_seed: Vec<u8>,
    sealed: Vec<u8>,
) -> Result<SealOpening, CoreError> {
    let x = Zeroizing::new(x25519_secret);
    let m = Zeroizing::new(mlkem_seed);
    let key = OpenKey {
        x_secret: Zeroizing::new(fixed::<32>("x25519 secret", &x)?),
        mlkem_seed: Some(Zeroizing::new(fixed::<{ MLKEM768_SEED_BYTES }>(
            "ml-kem seed",
            &m,
        )?)),
    };
    open(Form::Hybrid, &label, &context, key, &sealed)
}

/// Open an X25519 seal with the recipient's X25519 secret, as `open_with_key_hybrid`.
#[uniffi::export]
pub fn open_with_key_x25519(
    label: Vec<u8>,
    context: Vec<u8>,
    x25519_secret: Vec<u8>,
    sealed: Vec<u8>,
) -> Result<SealOpening, CoreError> {
    let x = Zeroizing::new(x25519_secret);
    let key = OpenKey {
        x_secret: Zeroizing::new(fixed::<32>("x25519 secret", &x)?),
        mlkem_seed: None,
    };
    open(Form::X25519, &label, &context, key, &sealed)
}

/// The data a seal of `class_bytes` holds: `class - header - tag - 4`. `hybrid`
/// false is the X25519 form. Refuses a class past `SEAL_MAX_CLASS_BYTES` or
/// smaller than its overhead (`InvalidInput`).
#[uniffi::export]
pub fn seal_to_key_capacity(hybrid: bool, class_bytes: u32) -> Result<u32, CoreError> {
    let form = if hybrid { Form::Hybrid } else { Form::X25519 };
    capacity(form, class_bytes).map(|c| c as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mlkem::mlkem768_public_key_from_seed;

    const LABEL: &[u8] = b"anchat-glog-wrap-v1";
    const CONTEXT: &[u8] = b"log-0001";

    struct Keys {
        x_secret: Vec<u8>,
        x_pub: Vec<u8>,
        m_seed: Vec<u8>,
        m_pub: Vec<u8>,
    }

    fn keys(tag: u8) -> Keys {
        let x_secret = vec![tag; 32];
        let m_seed = vec![tag ^ 0x5a; 64];
        Keys {
            x_pub: x25519_public_array(&x_secret.clone().try_into().unwrap()).to_vec(),
            m_pub: mlkem768_public_key_from_seed(m_seed.clone()).unwrap(),
            x_secret,
            m_seed,
        }
    }

    fn healthy() {
        rng::health_check().unwrap();
    }

    fn hybrid(k: &Keys, pt: &[u8], class: u32, seed: Option<Vec<u8>>) -> Vec<u8> {
        seal_to_key_hybrid(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_pub.clone(),
            k.m_pub.clone(),
            pt.to_vec(),
            class,
            seed,
        )
        .unwrap()
    }

    fn open_h(k: &Keys, sealed: &[u8]) -> Result<SealOpening, CoreError> {
        open_with_key_hybrid(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_secret.clone(),
            k.m_seed.clone(),
            sealed.to_vec(),
        )
    }

    fn open_x(k: &Keys, sealed: &[u8]) -> Result<SealOpening, CoreError> {
        open_with_key_x25519(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_secret.clone(),
            sealed.to_vec(),
        )
    }

    fn opened(p: &[u8]) -> SealOpening {
        SealOpening::Opened {
            plaintext: p.to_vec(),
        }
    }

    #[test]
    fn a_hybrid_seal_opens_for_its_key_and_is_the_class() {
        healthy();
        let k = keys(1);
        let s = hybrid(&k, b"state key", 1400, None);
        assert_eq!(s.len(), 1400);
        assert_eq!(s[0], SEAL_SUITE);
        assert_eq!(open_h(&k, &s).unwrap(), opened(b"state key"));
    }

    #[test]
    fn an_x25519_seal_opens_for_its_key_and_is_the_class() {
        healthy();
        let k = keys(2);
        let s = seal_to_key_x25519(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_pub.clone(),
            b"door".to_vec(),
            512,
            None,
        )
        .unwrap();
        assert_eq!(s.len(), 512);
        assert_eq!(open_x(&k, &s).unwrap(), opened(b"door"));
    }

    #[test]
    fn the_empty_plaintext_and_a_full_class_both_seal() {
        healthy();
        let k = keys(3);
        let cap = seal_to_key_capacity(true, 1300).unwrap() as usize;
        assert_eq!(cap, 1300 - SEAL_HEADER_BYTES_HYBRID - 16 - 4);
        for pt in [vec![], vec![7u8; cap]] {
            let s = hybrid(&k, &pt, 1300, None);
            assert_eq!(open_h(&k, &s).unwrap(), opened(&pt));
        }
    }

    #[test]
    fn a_plaintext_over_the_class_is_refused_by_name() {
        healthy();
        let k = keys(4);
        let cap = seal_to_key_capacity(true, 1300).unwrap();
        let e = seal_to_key_hybrid(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_pub.clone(),
            k.m_pub.clone(),
            vec![0u8; cap as usize + 1],
            1300,
            None,
        )
        .unwrap_err();
        assert!(
            matches!(e, CoreError::PlaintextTooLarge { length, capacity } if length == cap + 1 && capacity == cap)
        );
    }

    #[test]
    fn a_class_smaller_than_its_overhead_or_past_the_bound_is_refused() {
        assert!(matches!(
            seal_to_key_capacity(true, SEAL_HEADER_BYTES_HYBRID as u32 + 19),
            Err(CoreError::InvalidInput { .. })
        ));
        assert_eq!(
            seal_to_key_capacity(false, SEAL_HEADER_BYTES_X25519 as u32 + 20).unwrap(),
            0
        );
        assert!(matches!(
            seal_to_key_capacity(false, SEAL_MAX_CLASS_BYTES + 1),
            Err(CoreError::InvalidInput { .. })
        ));
    }

    #[test]
    fn another_key_answers_not_mine() {
        healthy();
        let (a, b) = (keys(5), keys(6));
        let s = hybrid(&a, b"for a", 1400, None);
        assert_eq!(open_h(&b, &s).unwrap(), SealOpening::NotMine);
        // The right X25519 half with the wrong ML-KEM half is not the key either.
        let mixed = Keys {
            x_secret: a.x_secret.clone(),
            x_pub: a.x_pub.clone(),
            m_seed: b.m_seed.clone(),
            m_pub: b.m_pub.clone(),
        };
        assert_eq!(open_h(&mixed, &s).unwrap(), SealOpening::NotMine);
        // An X25519 key tried on a hybrid seal reads the ciphertext as the box.
        assert_eq!(open_x(&a, &s).unwrap(), SealOpening::NotMine);
    }

    #[test]
    fn another_label_or_context_answers_not_mine() {
        healthy();
        let k = keys(7);
        let s = hybrid(&k, b"bound", 1400, None);
        let other_label = open_with_key_hybrid(
            b"anchat-glog-box-v1".to_vec(),
            CONTEXT.to_vec(),
            k.x_secret.clone(),
            k.m_seed.clone(),
            s.clone(),
        );
        assert_eq!(other_label.unwrap(), SealOpening::NotMine);
        let other_context = open_with_key_hybrid(
            LABEL.to_vec(),
            b"log-0002".to_vec(),
            k.x_secret.clone(),
            k.m_seed.clone(),
            s,
        );
        assert_eq!(other_context.unwrap(), SealOpening::NotMine);
    }

    #[test]
    fn a_tampered_box_or_header_answers_not_mine() {
        healthy();
        let k = keys(8);
        let s = hybrid(&k, b"intact", 1400, None);
        for at in [5usize, 40, SEAL_HEADER_BYTES_HYBRID + 3, 1399] {
            let mut t = s.clone();
            t[at] ^= 0x01;
            assert_eq!(open_h(&k, &t).unwrap(), SealOpening::NotMine, "byte {at}");
        }
    }

    #[test]
    fn a_suite_that_is_not_ours_is_named() {
        healthy();
        let k = keys(9);
        let mut s = hybrid(&k, b"x", 1400, None);
        s[0] = 0;
        assert!(matches!(open_h(&k, &s), Err(CoreError::MissingSuite)));
        s[0] = 2;
        assert!(matches!(
            open_h(&k, &s),
            Err(CoreError::SuiteUnsupported { suite: 2 })
        ));
    }

    #[test]
    fn short_bytes_and_bad_ephemerals_are_malformed_not_not_mine() {
        healthy();
        let k = keys(10);
        assert!(matches!(
            open_h(&k, &[1u8; SEAL_HEADER_BYTES_HYBRID + 19]),
            Err(CoreError::SealMalformed { .. })
        ));
        let mut s = hybrid(&k, b"x", 1400, None);
        // A low-order ephemeral (u = 0).
        s[1..33].copy_from_slice(&[0u8; 32]);
        assert!(
            matches!(open_h(&k, &s), Err(CoreError::SealMalformed { reason }) if reason.contains("low order"))
        );
        // A non-canonical one (top bit set).
        s[1..33].copy_from_slice(&[0xffu8; 32]);
        assert!(
            matches!(open_h(&k, &s), Err(CoreError::SealMalformed { reason }) if reason.contains("canonical"))
        );
    }

    #[test]
    fn a_recipient_key_that_is_non_canonical_or_low_order_is_refused() {
        healthy();
        let k = keys(11);
        for bad in [[0u8; 32], {
            let mut p = [0xffu8; 32];
            p[0] = 0xed;
            p[31] = 0x7f;
            p
        }] {
            let e = seal_to_key_x25519(
                LABEL.to_vec(),
                CONTEXT.to_vec(),
                bad.to_vec(),
                b"x".to_vec(),
                512,
                None,
            )
            .unwrap_err();
            assert!(matches!(e, CoreError::InvalidInput { .. }), "{bad:?}");
        }
        // An ML-KEM key that fails the FIPS 203 modulus check.
        let e = seal_to_key_hybrid(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_pub.clone(),
            vec![0xff; MLKEM768_PUBLIC_KEY_BYTES],
            b"x".to_vec(),
            1400,
            None,
        )
        .unwrap_err();
        assert!(matches!(e, CoreError::InvalidInput { .. }));
    }

    #[test]
    fn a_pad_the_sealer_got_wrong_is_named_after_the_box_opens() {
        // Build a box under the right key whose pad is not the one encoding, by
        // the seal's own KDF, so it authenticates: the opener names it.
        let k = keys(12);
        let eph = [0x33u8; 32];
        let eph_pub = x25519_public_array(&eph);
        let x_pub: [u8; 32] = k.x_pub.clone().try_into().unwrap();
        let x_ss = x25519_dalek::x25519(eph, x_pub);
        let key = seal_key(LABEL, CONTEXT, 1, &eph_pub, None, &x_pub, None, &x_ss, None);
        for (padded, want) in [
            (
                {
                    let mut p = vec![0u8; 64];
                    p[3] = 61;
                    p
                },
                "pad-length",
            ),
            (
                {
                    let mut p = vec![0u8; 64];
                    p[3] = 2;
                    p[10] = 1;
                    p
                },
                "pad-not-zero",
            ),
        ] {
            let boxed = XSalsa20Poly1305::new(GenericArray::from_slice(&*key))
                .encrypt(GenericArray::from_slice(&ZERO_NONCE), padded.as_slice())
                .unwrap();
            let mut s = vec![1u8];
            s.extend_from_slice(&eph_pub);
            s.extend_from_slice(&boxed);
            assert!(
                matches!(open_x(&k, &s), Err(CoreError::SealMalformed { ref reason }) if reason.starts_with(want)),
                "{want}"
            );
        }
    }

    #[test]
    fn the_derandomised_form_is_deterministic_and_opens() {
        let k = keys(13);
        let seed = vec![0x42u8; 32];
        let a = hybrid(&k, b"P", 1400, Some(seed.clone()));
        let b = hybrid(&k, b"P", 1400, Some(seed.clone()));
        assert_eq!(a, b);
        assert_eq!(open_h(&k, &a).unwrap(), opened(b"P"));
    }

    #[test]
    fn a_reused_seed_with_another_plaintext_gives_another_ephemeral_and_ciphertext() {
        let k = keys(14);
        let seed = vec![0x42u8; 32];
        let a = hybrid(&k, b"P1", 1400, Some(seed.clone()));
        let b = hybrid(&k, b"P2", 1400, Some(seed.clone()));
        assert_ne!(a[1..33], b[1..33], "the ephemeral X25519 key");
        assert_ne!(
            a[33..SEAL_HEADER_BYTES_HYBRID],
            b[33..SEAL_HEADER_BYTES_HYBRID],
            "the ML-KEM ciphertext"
        );
        assert_ne!(a[SEAL_HEADER_BYTES_HYBRID..], b[SEAL_HEADER_BYTES_HYBRID..]);
        // Another class, label or context moves it too.
        let c = hybrid(&k, b"P1", 1500, Some(seed.clone()));
        assert_ne!(a[1..33], c[1..33], "the class is bound");
    }

    #[test]
    fn a_seed_of_another_length_is_refused() {
        let k = keys(15);
        let e = seal_to_key_hybrid(
            LABEL.to_vec(),
            CONTEXT.to_vec(),
            k.x_pub.clone(),
            k.m_pub.clone(),
            b"P".to_vec(),
            1400,
            Some(vec![0u8; 31]),
        )
        .unwrap_err();
        assert!(matches!(
            e,
            CoreError::InvalidLength {
                expected: 32,
                got: 31,
                ..
            }
        ));
    }

    #[test]
    fn two_random_seals_of_one_plaintext_differ() {
        healthy();
        let k = keys(16);
        assert_ne!(hybrid(&k, b"P", 1400, None), hybrid(&k, b"P", 1400, None));
    }
}
