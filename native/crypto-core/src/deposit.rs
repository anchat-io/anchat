//! `deposit_peek`: the OUTER layer of a mailbox deposit, opened and read, and
//! nothing more.
//!
//! It is a port of `openDeposit` and its plaintext reader in
//! `src/data/crypto/v2/deposit.ts`, step for step and refusal for refusal, for the
//! iOS notification extension: it learns the `kind`, the `tell` and the sender's
//! ids of a deposit with this device's delivery keys alone. No ratchet, no
//! session, no sender certificate: the body is checked for its SHAPE (the kind's
//! rules, as the TS reader does) and is never returned. The one thing read from
//! a body is a GROUP deposit's `group_id`, which the group payload carries in
//! the clear (needing no group key): an UNTRUSTED hint, like the tell and the
//! sender, so the extension can name and mute a group. It writes nothing, steps
//! nothing and keeps no state; every secret it is handed is zeroized on the way
//! out. `tests/vectors/deposit-peek.json` holds it to the TS opener, both ways,
//! every refusal by name (`tests/deposit_peek_vectors.rs`,
//! `tests/specs/deposit-peek-vectors.test.ts`).
//!
//! ONE FACT PER REFUSAL. Each way the TS opener refuses is a variant here of the
//! same name (`DepositPeekError`), never a panic and never folded into another:
//! "this deposit is not for any key I hold" (`KeyUnknown`) and "I hold the key
//! and the box does not open" (`Unopenable`) are two different facts, as they are
//! in the log of the app.

use crypto_secretbox::aead::{generic_array::GenericArray, Aead, KeyInit};
use crypto_secretbox::XSalsa20Poly1305;
use hkdf::Hkdf;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::curve::{x25519_public_array, X25519_KEY_BYTES};
use crate::mlkem::{keygen_array, MLKEM768_CIPHERTEXT_BYTES, MLKEM768_SEED_BYTES};

/// `DEPOSIT_WIRE_VERSION` (`deposit.ts`): the sealed plaintext carries the tell.
const WIRE_VERSION: u8 = 2;
/// `DEPOSIT_CLASS_BYTES`, `DEPOSIT_HEADER_BYTES`, `DEPOSIT_MAX_CLASSES`,
/// `WIRE_AEAD_OVERHEAD_BYTES`: generated from `wireSizes.json` with the client's and
/// the functions' copies (`wire_sizes_gen.rs`, `scripts/wire-sizes-codegen.mjs`), never
/// written here by hand. The vector tests pin them to `deposit.json`.
use crate::wire_sizes_gen::{
    AEAD_OVERHEAD_BYTES, DEPOSIT_CLASS_BYTES as CLASS_BYTES, DEPOSIT_HEADER_BYTES as HEADER_BYTES,
    DEPOSIT_MAX_CLASSES as MAX_CLASSES,
};
/// `DELIVERY_KEY_ID_BYTES`: the first four bytes of the delivery-keys commitment.
const KEY_ID_BYTES: usize = 4;
const NONCE_BYTES: usize = 24;
const LABEL_DEPOSIT: &str = "anchat-deposit-v1";
/// The suites this build reads (`KNOWN_SUITES`): suite 1, X25519 + ML-KEM-768 +
/// XSalsa20-Poly1305.
const SUITE_KNOWN: u8 = 1;

/// Header offsets (all big-endian).
const OFF_SUITE: usize = 1;
const OFF_KEY_ID: usize = 2;
const OFF_EPH: usize = OFF_KEY_ID + KEY_ID_BYTES;
const OFF_MLKEM_CT: usize = OFF_EPH + X25519_KEY_BYTES;
const OFF_NONCE: usize = OFF_MLKEM_CT + MLKEM768_CIPHERTEXT_BYTES;
const _: () = assert!(OFF_NONCE + NONCE_BYTES == HEADER_BYTES);

/// How a deposit's body is opened (`DEPOSIT_KIND`).
const KIND_RATCHET: u8 = 0x02;
const KIND_CONFIRM: u8 = 0x03;
const KIND_HANDSHAKE: u8 = 0x04;
const KIND_INTRO_HANDSHAKE: u8 = 0x05;
const KIND_ROSTER_HANDSHAKE: u8 = 0x06;
const KIND_CALL_RATCHET: u8 = 0x12;
const KIND_CALL_CONFIRM: u8 = 0x13;
const KIND_CALL_HANDSHAKE: u8 = 0x14;
const KIND_GROUP: u8 = 0x20;
const KIND_DECOY: u8 = 0x7f;

/// The envelope kind byte (`directEnvelope.ts`) the body of a pairwise kind begins with.
const ENVELOPE_RATCHET: u8 = 2;
const ENVELOPE_CONFIRM: u8 = 3;
const ENVELOPE_HANDSHAKE: u8 = 4;

/// `DEPOSIT_TELL`: NOTHING 0 .. INVITATION 6.
const TELL_NOTHING: u8 = 0x00;
const TELL_MAX: u8 = 0x06;

/// An Orama capability token's longest form (`DOOR_TOKEN_MAX`).
const DOOR_TOKEN_MAX: usize = 2048;

/// A roster proof's label and its bound on links (`rosterProof.ts`).
const ROSTER_PROOF_LABEL: &str = "anchat-roster-proof-v1";
const ROSTER_PROOF_MAX_LINKS: usize = 64;

/// One delivery key of this device, as the TS opener holds it
/// (`DeliveryKeyPair`, `deliveryKey.ts`): the two SECRETS and the id a deposit
/// names it by. The public halves are not passed: the key derivation binds them,
/// and they are recomputed here from the secrets, exactly as the pair's own
/// fields are.
#[derive(uniffi::Record)]
pub struct DeliveryRingKey {
    /// `hash[0..4]` of the key's commitment (`deliveryKeyId`): 4 bytes.
    pub key_id: Vec<u8>,
    /// The X25519 secret: 32 bytes.
    pub x25519_secret: Vec<u8>,
    /// The 64-byte FIPS 203 SEED (`d ‖ z`), the stored form of every ML-KEM
    /// secret in the app — never the expanded 2400-byte key.
    pub mlkem_seed: Vec<u8>,
}

/// What the outer layer of a deposit says. UNTRUSTED, every field: the sender
/// set them and nothing binds them to the event inside until the inner layers
/// open. A decoy answers empty ids.
///
/// `group_id` is a HINT of the same kind, never a fact: for a GROUP deposit it is
/// the `group_id` the group payload names in the clear (`parseGroupPayload`,
/// `groupEnvelope.ts`: the context a recipient needs before it can derive any
/// key), read from the opened outer box with no group key and no ratchet step. It
/// is not covered by the sender certificate until the inner layers open, which
/// only the app does: a member who lies about it moves, at worst, one
/// notification's title or mute onto another group of the account. The empty
/// string for every other kind and for a decoy.
#[derive(Debug, PartialEq, Eq, uniffi::Record)]
pub struct DepositPeek {
    pub kind: u8,
    pub tell: u8,
    pub sender_user_id: String,
    pub sender_device_id: String,
    pub group_id: String,
}

/// A deposit refused, by the name the TS opener refuses it with.
#[derive(Debug, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum DepositPeekError {
    /// The mailbox id is not 32 lowercase hex characters (a plain `Error` in TS).
    #[error("mailbox_id is 32 lowercase hex characters")]
    MailboxIdInvalid,

    /// A ring entry is not the shape the TS pair has (`DeliveryKeyError` `malformed`).
    #[error("delivery ring key: {what} must be {expected} bytes, got {got}")]
    RingKeyMalformed {
        what: String,
        expected: u32,
        got: u32,
    },

    /// `DEPOSIT_MALFORMED:size`: not a whole number of classes within the bound.
    #[error("deposit: {got} bytes is not a whole number of classes [DEPOSIT_MALFORMED:size]")]
    MalformedSize { got: u64 },

    /// `DEPOSIT_MALFORMED:version`.
    #[error("deposit: wire version {got} [DEPOSIT_MALFORMED:version]")]
    MalformedVersion { got: u8 },

    /// `MissingSuiteError`: zero is not a suite.
    #[error("deposit names no cipher suite")]
    SuiteMissing,

    /// `UnsupportedSuiteError`: a suite this build cannot read.
    #[error("deposit uses cipher suite {suite}, which this version cannot read")]
    SuiteUnsupported { suite: u8 },

    /// `DEPOSIT_KEY_UNKNOWN`: sealed to a delivery key this device does not hold.
    #[error("deposit: sealed to a delivery key this device does not hold [DEPOSIT_KEY_UNKNOWN]")]
    KeyUnknown,

    /// `DEPOSIT_UNOPENABLE`: a degenerate ephemeral key, or the box does not open
    /// (another mailbox, another key, altered bytes).
    #[error("deposit: cannot be opened [DEPOSIT_UNOPENABLE]")]
    Unopenable,

    /// `pad-length`: the announced length runs past the plaintext.
    #[error("deposit pad: announces {announced} bytes, holds {held} [pad-length]")]
    PadLength { announced: u32, held: u32 },

    /// `pad-not-zero`.
    #[error("deposit pad: byte {at} of the pad is not zero [pad-not-zero]")]
    PadNotZero { at: u32 },

    /// `pad-class`: the data fits fewer classes than the deposit has.
    #[error("deposit pad: {length} bytes of data fit fewer than {classes} classes [pad-class]")]
    PadClass { length: u32, classes: u32 },

    /// `DEPOSIT_KIND_UNKNOWN`.
    #[error("deposit: kind 0x{kind:02x} [DEPOSIT_KIND_UNKNOWN]")]
    KindUnknown { kind: u8 },

    /// `DEPOSIT_TELL_UNKNOWN`: a tell that is not one byte of a known value, or a
    /// decoy that tells anything.
    #[error("deposit: unknown tell [DEPOSIT_TELL_UNKNOWN]")]
    TellUnknown,

    /// `DEPOSIT_KIND_MISMATCH`: the body is not the envelope its kind carries.
    #[error("deposit: the body is not the envelope of kind 0x{kind:02x} [DEPOSIT_KIND_MISMATCH]")]
    KindMismatch { kind: u8 },

    /// `DEPOSIT_HINT_MALFORMED`: the sender's hint or the body's framing.
    #[error("deposit: the hint is malformed [DEPOSIT_HINT_MALFORMED]")]
    HintMalformed,

    /// `GROUP_PAYLOAD_MALFORMED`: a group deposit whose payload `parseGroupPayload`
    /// would refuse (not JSON, wrong `type` or `v`, a field of the context missing or
    /// of the wrong shape). The suite is judged first, as the TS parser does, and is
    /// then `SuiteMissing` / `SuiteUnsupported`, never this.
    #[error("deposit: the group payload is malformed [GROUP_PAYLOAD_MALFORMED]")]
    GroupPayloadMalformed,
}

/// Open the outer layer of one deposit and read what it tells.
///
/// In the order `openDeposit` runs it: the ring's shape (the TS pair cannot be
/// built from a wrong-sized secret) → the mailbox id → the framing → the key the
/// deposit's id names (the first ring entry whose id it is, the ring's order: the
/// current key, then the previous) → X25519 → ML-KEM-768 decapsulation → the
/// deposit key → the box → the pad → the kind, the canonical fields, the tell,
/// the hint.
#[uniffi::export]
pub fn deposit_peek(
    deposit: Vec<u8>,
    mailbox_id: String,
    ring: Vec<DeliveryRingKey>,
) -> Result<DepositPeek, DepositPeekError> {
    let ring = ring_checked(ring)?;
    require_mailbox_id(&mailbox_id)?;
    let k = check_framing(&deposit)?;
    let suite = deposit[OFF_SUITE];
    let key_id = &deposit[OFF_KEY_ID..OFF_EPH];
    let pair = ring
        .iter()
        .find(|p| bool::from(p.key_id[..].ct_eq(key_id)))
        .ok_or(DepositPeekError::KeyUnknown)?;

    let eph_pub = &deposit[OFF_EPH..OFF_MLKEM_CT];
    let mlkem_ct = &deposit[OFF_MLKEM_CT..OFF_NONCE];
    let nonce = &deposit[OFF_NONCE..HEADER_BYTES];

    let mut eph = [0u8; 32];
    eph.copy_from_slice(eph_pub);
    let x_ss = Zeroizing::new(x25519_dalek::x25519(*pair.x25519_secret, eph));
    // A low-order ephemeral key nulls the classical half: unopenable, the name
    // every deposit nobody can open gets.
    if x_ss.iter().fold(0u8, |a, b| a | b) == 0 {
        return Err(DepositPeekError::Unopenable);
    }
    let x_pub = x25519_public_array(&pair.x25519_secret);
    let (m_pub, m_sk) = keygen_array(&pair.mlkem_seed);
    let ct_arr: [u8; MLKEM768_CIPHERTEXT_BYTES] = mlkem_ct
        .try_into()
        .expect("a slice of the header's own width");
    let m_ss = Zeroizing::new(libcrux_ml_kem::mlkem768::decapsulate(
        &m_sk,
        &libcrux_ml_kem::mlkem768::MlKem768Ciphertext::from(ct_arr),
    ));

    let info = canonical(&[
        Field::Str(LABEL_DEPOSIT),
        Field::Num(suite as u64),
        Field::Num(WIRE_VERSION as u64),
        Field::Bytes(key_id),
        Field::Bytes(eph_pub),
        Field::Bytes(mlkem_ct),
        Field::Str(&mailbox_id),
        Field::Bytes(&x_pub),
        Field::Bytes(m_pub.as_slice()),
    ]);
    let ikm = Zeroizing::new(canonical(&[Field::Bytes(&*x_ss), Field::Bytes(&*m_ss)]));
    let mut key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, &ikm)
        .expand(&info, &mut *key)
        .expect("32 bytes is within 255 * 32");

    let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(&*key));
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(GenericArray::from_slice(nonce), &deposit[HEADER_BYTES..])
            .map_err(|_| DepositPeekError::Unopenable)?,
    );
    read_plaintext(&plaintext, k)
}

/// Every ring entry checked for its shape before any is used, and held zeroizing.
fn ring_checked(ring: Vec<DeliveryRingKey>) -> Result<Vec<Pair>, DepositPeekError> {
    ring.into_iter()
        .map(|r| {
            let key_id = Zeroizing::new(r.key_id);
            let x = Zeroizing::new(r.x25519_secret);
            let m = Zeroizing::new(r.mlkem_seed);
            Ok(Pair {
                key_id: sized("delivery key id", &key_id)?,
                x25519_secret: Zeroizing::new(sized("delivery x25519 secret", &x)?),
                mlkem_seed: Zeroizing::new(sized("delivery ML-KEM seed", &m)?),
            })
        })
        .collect()
}

/// A ring entry whose shape was checked; its secrets are zeroized when it drops.
struct Pair {
    key_id: [u8; KEY_ID_BYTES],
    x25519_secret: Zeroizing<[u8; 32]>,
    mlkem_seed: Zeroizing<[u8; MLKEM768_SEED_BYTES]>,
}

fn sized<const N: usize>(what: &str, bytes: &[u8]) -> Result<[u8; N], DepositPeekError> {
    <[u8; N]>::try_from(bytes).map_err(|_| DepositPeekError::RingKeyMalformed {
        what: what.to_string(),
        expected: N as u32,
        got: bytes.len() as u32,
    })
}

fn require_mailbox_id(id: &str) -> Result<(), DepositPeekError> {
    let ok = id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if ok {
        Ok(())
    } else {
        Err(DepositPeekError::MailboxIdInvalid)
    }
}

/// The framing the server checks too (`checkDepositFraming`): size, version, suite.
fn check_framing(deposit: &[u8]) -> Result<usize, DepositPeekError> {
    let k = deposit.len() / CLASS_BYTES;
    if deposit.len() % CLASS_BYTES != 0 || k < 1 || k > MAX_CLASSES {
        return Err(DepositPeekError::MalformedSize {
            got: deposit.len() as u64,
        });
    }
    if deposit[0] != WIRE_VERSION {
        return Err(DepositPeekError::MalformedVersion { got: deposit[0] });
    }
    match deposit[OFF_SUITE] {
        0 => Err(DepositPeekError::SuiteMissing),
        SUITE_KNOWN => Ok(k),
        suite => Err(DepositPeekError::SuiteUnsupported { suite }),
    }
}

/// The plaintext bytes a deposit of `k` classes carries (`depositPlaintextBytes`).
fn plaintext_bytes(k: usize) -> usize {
    k * CLASS_BYTES - HEADER_BYTES - AEAD_OVERHEAD_BYTES
}

/// The smallest `k` whose plaintext holds `4 + data` (`depositClassesFor`).
fn classes_for(data: usize) -> Option<usize> {
    (1..=MAX_CLASSES).find(|k| 4 + data <= plaintext_bytes(*k))
}

fn read_plaintext(plaintext: &[u8], k: usize) -> Result<DepositPeek, DepositPeekError> {
    let length = u32::from_be_bytes(plaintext[0..4].try_into().expect("four bytes")) as usize;
    if length > plaintext.len() - 4 {
        return Err(DepositPeekError::PadLength {
            announced: length as u32,
            held: (plaintext.len() - 4) as u32,
        });
    }
    if let Some(i) = (4 + length..plaintext.len()).find(|i| plaintext[*i] != 0) {
        return Err(DepositPeekError::PadNotZero { at: i as u32 });
    }
    if classes_for(length) != Some(k) {
        return Err(DepositPeekError::PadClass {
            length: length as u32,
            classes: k as u32,
        });
    }
    if length < 1 {
        return Err(DepositPeekError::KindUnknown { kind: 0 });
    }
    let kind = plaintext[4];
    if !matches!(
        kind,
        KIND_DECOY | KIND_INTRO_HANDSHAKE | KIND_ROSTER_HANDSHAKE | KIND_GROUP
    ) && envelope_of_kind(kind).is_none()
    {
        return Err(DepositPeekError::KindUnknown { kind });
    }
    let fields =
        parse_canonical(&plaintext[5..4 + length]).map_err(|_| DepositPeekError::HintMalformed)?;
    if fields.len() != 4 {
        return Err(DepositPeekError::HintMalformed);
    }
    if fields[3].len() != 1 {
        return Err(DepositPeekError::TellUnknown);
    }
    let tell = fields[3][0];
    let sender_user_id = decode_text(fields[0]).ok_or(DepositPeekError::HintMalformed)?;
    let sender_device_id = decode_text(fields[1]).ok_or(DepositPeekError::HintMalformed)?;
    let group_id = require_hint(kind, &sender_user_id, &sender_device_id, fields[2])?;
    require_tell(kind, tell)?;
    Ok(DepositPeek {
        kind,
        tell,
        sender_user_id,
        sender_device_id,
        group_id,
    })
}

fn envelope_of_kind(kind: u8) -> Option<u8> {
    match kind {
        KIND_RATCHET | KIND_CALL_RATCHET => Some(ENVELOPE_RATCHET),
        KIND_CONFIRM | KIND_CALL_CONFIRM => Some(ENVELOPE_CONFIRM),
        KIND_HANDSHAKE | KIND_CALL_HANDSHAKE => Some(ENVELOPE_HANDSHAKE),
        _ => None,
    }
}

/// `requireTell`: a known value, and a decoy tells nothing.
fn require_tell(kind: u8, tell: u8) -> Result<(), DepositPeekError> {
    if tell > TELL_MAX || (kind == KIND_DECOY && tell != TELL_NOTHING) {
        return Err(DepositPeekError::TellUnknown);
    }
    Ok(())
}

/// `requireHint`: the hint and the body, judged by the rules of their kind.
fn require_hint(
    kind: u8,
    sender_user_id: &str,
    sender_device_id: &str,
    body: &[u8],
) -> Result<String, DepositPeekError> {
    if kind == KIND_DECOY {
        if !sender_user_id.is_empty() || !sender_device_id.is_empty() || !body.is_empty() {
            return Err(DepositPeekError::HintMalformed);
        }
        return Ok(String::new());
    }
    if kind == KIND_INTRO_HANDSHAKE {
        require_sender(sender_user_id, sender_device_id, body)?;
        read_intro_handshake_body(body)?;
        return Ok(String::new());
    }
    if kind == KIND_GROUP {
        require_sender(sender_user_id, sender_device_id, body)?;
        return read_group_deposit_body(body);
    }
    if kind == KIND_ROSTER_HANDSHAKE {
        require_sender(sender_user_id, sender_device_id, body)?;
        read_roster_handshake_body(body)?;
        return Ok(String::new());
    }
    let envelope = envelope_of_kind(kind).ok_or(DepositPeekError::KindUnknown { kind })?;
    require_sender(sender_user_id, sender_device_id, body)?;
    if body[0] != envelope {
        return Err(DepositPeekError::KindMismatch { kind });
    }
    Ok(String::new())
}

fn require_sender(user: &str, device: &str, body: &[u8]) -> Result<(), DepositPeekError> {
    if !is_user_id(user) || !is_device_id(device) || body.is_empty() {
        return Err(DepositPeekError::HintMalformed);
    }
    Ok(())
}

/// `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/` (`senderCert.ts`).
fn is_user_id(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() != 36 {
        return false;
    }
    b.iter().enumerate().all(|(i, c)| match i {
        8 | 13 | 18 | 23 => *c == b'-',
        14 => *c == b'4',
        19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
        _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
    })
}

/// `/^[A-Za-z0-9-]{1,64}$/` (`rosterWire.ts`).
fn is_device_id(v: &str) -> bool {
    !v.is_empty() && v.len() <= 64 && v.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

/// `readIntroHandshakeBody`, for its refusals: two canonical fields, a door token
/// of the gateway's shape and a handshake envelope.
fn read_intro_handshake_body(body: &[u8]) -> Result<(), DepositPeekError> {
    let fields = parse_canonical(body).map_err(|_| DepositPeekError::HintMalformed)?;
    if fields.len() != 2 {
        return Err(DepositPeekError::HintMalformed);
    }
    let token = decode_text(fields[0]).ok_or(DepositPeekError::HintMalformed)?;
    if token.len() > DOOR_TOKEN_MAX || !is_door_token(&token) {
        return Err(DepositPeekError::HintMalformed);
    }
    let envelope = fields[1];
    if envelope.is_empty() || envelope[0] != ENVELOPE_HANDSHAKE {
        return Err(DepositPeekError::KindMismatch {
            kind: KIND_INTRO_HANDSHAKE,
        });
    }
    Ok(())
}

/// `readRosterHandshakeBody`, for its refusals: two canonical fields, a roster proof of its
/// shape (`readRosterProof`: the label, the form `links` with 1..=64 non-empty links or the
/// form `door` with one door token) and a handshake envelope. The links are not parsed here:
/// nothing in the peek judges them.
fn read_roster_handshake_body(body: &[u8]) -> Result<(), DepositPeekError> {
    let fields = parse_canonical(body).map_err(|_| DepositPeekError::HintMalformed)?;
    if fields.len() != 2 {
        return Err(DepositPeekError::HintMalformed);
    }
    let proof = parse_canonical(fields[0]).map_err(|_| DepositPeekError::HintMalformed)?;
    if proof.len() < 3 || decode_text(proof[0]).as_deref() != Some(ROSTER_PROOF_LABEL) {
        return Err(DepositPeekError::HintMalformed);
    }
    let items = &proof[2..];
    match decode_text(proof[1]).as_deref() {
        Some("links") => {
            if items.len() > ROSTER_PROOF_MAX_LINKS || items.iter().any(|l| l.is_empty()) {
                return Err(DepositPeekError::HintMalformed);
            }
        }
        Some("door") => {
            if items.len() != 1 {
                return Err(DepositPeekError::HintMalformed);
            }
            let token = decode_text(items[0]).ok_or(DepositPeekError::HintMalformed)?;
            if token.len() > DOOR_TOKEN_MAX || !is_door_token(&token) {
                return Err(DepositPeekError::HintMalformed);
            }
        }
        _ => return Err(DepositPeekError::HintMalformed),
    }
    let envelope = fields[1];
    if envelope.is_empty() || envelope[0] != ENVELOPE_HANDSHAKE {
        return Err(DepositPeekError::KindMismatch {
            kind: KIND_ROSTER_HANDSHAKE,
        });
    }
    Ok(())
}

/// `/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/` (`DOOR_TOKEN`).
fn is_door_token(t: &str) -> bool {
    let b = t.as_bytes();
    let part = |p: &[u8]| {
        !p.is_empty()
            && p.iter()
                .all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
    };
    match b.iter().position(|c| *c == b'.') {
        Some(dot) => part(&b[..dot]) && part(&b[dot + 1..]),
        None => false,
    }
}

/// `readGroupDepositBody`, for its refusals: two canonical fields, a payload that
/// is a JSON object and the extension slot. Then the one thing the peek takes from
/// the payload: the group it names (`group_id`), read as `parseGroupPayload` reads
/// it. An UNTRUSTED hint (see `DepositPeek`): no key is derived from it, no chain
/// stepped.
fn read_group_deposit_body(body: &[u8]) -> Result<String, DepositPeekError> {
    let fields = parse_canonical(body).map_err(|_| DepositPeekError::HintMalformed)?;
    if fields.len() != 2 {
        return Err(DepositPeekError::HintMalformed);
    }
    let payload = fields[0];
    if payload.is_empty() {
        return Err(DepositPeekError::HintMalformed);
    }
    if payload[0] != 0x7b {
        return Err(DepositPeekError::KindMismatch { kind: KIND_GROUP });
    }
    group_id_of_payload(payload)
}

/// `groupPayloadVersion` (`PAYLOAD_VERSION`, `groupEnvelope.ts`).
const GROUP_PAYLOAD_VERSION: f64 = 6.0;

/// `parseGroupPayload`, rule for rule and in its order (JSON → object → `type` →
/// `v` → suite → `group_id` → `epoch` → sender ids → `n` → `ciphertext` →
/// `signature`), answering the `group_id`. The suite is `requireKnownSuite`'s, and
/// like there its refusals are the suite's own (`SuiteMissing`,
/// `SuiteUnsupported`), not the payload's. `ciphertext` and `signature` are judged
/// as the TS judges them (a non-empty string; `fromBase64` never throws), and are
/// not decoded: nothing here opens them.
fn group_id_of_payload(payload: &[u8]) -> Result<String, DepositPeekError> {
    use serde_json::Value;
    let malformed = || DepositPeekError::GroupPayloadMalformed;
    let text = std::str::from_utf8(payload).map_err(|_| malformed())?;
    let raw: Value = serde_json::from_str(text).map_err(|_| malformed())?;
    let p = raw.as_object().ok_or_else(malformed)?;
    if p.get("type").and_then(Value::as_str) != Some("group") {
        return Err(malformed());
    }
    if p.get("v").and_then(Value::as_f64) != Some(GROUP_PAYLOAD_VERSION) {
        return Err(malformed());
    }
    // `requireKnownSuite`: absent, null, not an integer or not above 0 is no suite;
    // an integer this build does not read is an unsupported one.
    let suite = match p.get("suite").and_then(Value::as_f64) {
        Some(n) if n.fract() == 0.0 && n > 0.0 => n,
        _ => return Err(DepositPeekError::SuiteMissing),
    };
    if suite != SUITE_KNOWN as f64 {
        // The variant names the suite in one byte; a larger number saturates.
        return Err(DepositPeekError::SuiteUnsupported {
            suite: suite.min(255.0) as u8,
        });
    }
    let non_empty = |key: &str| match p.get(key).and_then(Value::as_str) {
        Some(s) if !s.is_empty() => Ok(s),
        _ => Err(malformed()),
    };
    let count = |key: &str| match p.get(key).and_then(Value::as_f64) {
        Some(n) if n.fract() == 0.0 && n >= 0.0 => Ok(()),
        _ => Err(malformed()),
    };
    let group_id = non_empty("group_id")?;
    count("epoch")?;
    non_empty("sender_user_id")?;
    non_empty("sender_device_id")?;
    count("n")?;
    non_empty("ciphertext")?;
    non_empty("signature")?;
    Ok(group_id.to_string())
}

/// `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)`: invalid
/// UTF-8 is refused and a leading byte-order mark is KEPT, as the bytes say, so two
/// byte strings never read as one id (a BOM-prefixed id then fails the id rules).
fn decode_text(bytes: &[u8]) -> Option<String> {
    std::str::from_utf8(bytes).ok().map(str::to_string)
}

/// `parseCanonical`: exactly the frames, nothing more, a frame running past the end refused.
fn parse_canonical(bytes: &[u8]) -> Result<Vec<&[u8]>, ()> {
    let mut fields = Vec::new();
    let mut o = 0usize;
    while o < bytes.len() {
        if o + 4 > bytes.len() {
            return Err(());
        }
        let length = u32::from_be_bytes(bytes[o..o + 4].try_into().expect("four bytes")) as usize;
        o += 4;
        if o + length > bytes.len() {
            return Err(());
        }
        fields.push(&bytes[o..o + length]);
        o += length;
    }
    Ok(fields)
}

pub(crate) enum Field<'a> {
    Bytes(&'a [u8]),
    Str(&'a str),
    /// A number, written as its decimal string (`canonicalBytes`).
    Num(u64),
}

/// `canonicalBytes`: each field `u32be(len) ‖ bytes`. Shared with `seal_to_key`
/// (`glog_seal.rs`), whose KDF frames its context the same way.
pub(crate) fn canonical(fields: &[Field]) -> Vec<u8> {
    let mut out = Vec::new();
    for f in fields {
        let owned;
        let body: &[u8] = match f {
            Field::Bytes(b) => b,
            Field::Str(s) => s.as_bytes(),
            Field::Num(n) => {
                owned = n.to_string();
                owned.as_bytes()
            }
        };
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(body);
    }
    out
}
