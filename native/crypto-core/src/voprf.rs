//! The client half of RFC 9497 VOPRF (mode 0x01), ristretto255-SHA512: the
//! private DIRECTORY, whose key is one permanent VOPRF key
//! pinned in the config overlay's `keys/directoryKeys.json`; and the token INPUTS of the intro
//! and lookup tokens, whose evaluation is POPRF
//! (`poprf.rs`).
//!
//! The blinded element is the input's point times a fresh uniform scalar, a
//! uniform element whatever the input (RFC 9497 §7.1, "Unconditional input
//! secrecy"). The answer carries a DLEQ proof that it was computed under the
//! pinned public key, checked here before any output exists, so the server
//! cannot answer one user under a key of its own (design S4, key consistency).
//!
//! Crate: `voprf` (facebook/voprf, the one opaque-ke builds on), pinned exactly,
//! over `curve25519-dalek`. Its correctness against the RFC is not taken on trust:
//! `tests/voprf_vectors.rs` runs RFC 9497 Appendix A.1.2 verbatim, and the server's
//! independent Go implementation (`serverless/introvoprf`) runs the same file.
//!
//! The server's evaluation is not exported to the app; it lives in Go. The tests
//! reach the crate's server side directly.
//!
//! Two token PURPOSES: intro tokens pay for a first deposit,
//! lookup tokens for one private directory lookup, each with its own input label
//! (and its own POPRF root and info, `poprf.rs`), so a token of one purpose never
//! redeems as the other.

use ::voprf::{EvaluationElement, Group, Proof, Ristretto255, VoprfClient};
use curve25519_dalek::scalar::Scalar;
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};
use crate::rng;

pub const VOPRF_ELEMENT_BYTES: usize = 32;
pub const VOPRF_SCALAR_BYTES: usize = 32;
pub const VOPRF_OUTPUT_BYTES: usize = 64;
pub const VOPRF_PROOF_BYTES: usize = 64;
pub const INTRO_TOKEN_NONCE_BYTES: usize = 32;

/// One issuance is at most this many tokens. The largest day's budget is 60; the server refuses past the same bound (introvoprf.MaxBatch).
pub const VOPRF_MAX_BATCH: usize = 64;

/// Protocol labels: changing one is a new token version, never an edit.
pub const INTRO_TOKEN_LABEL: &[u8] = b"anchat-intro-token-v1";

/// `len(label) + 4 + 32` = 57.
pub const INTRO_TOKEN_INPUT_BYTES: usize = INTRO_TOKEN_LABEL.len() + 4 + INTRO_TOKEN_NONCE_BYTES;

/// The lookup purpose's label, beside the intro one.
pub const LOOKUP_TOKEN_LABEL: &[u8] = b"anchat-lookup-token-v1";

/// `len(label) + 4 + 32` = 58.
pub const LOOKUP_TOKEN_INPUT_BYTES: usize = LOOKUP_TOKEN_LABEL.len() + 4 + INTRO_TOKEN_NONCE_BYTES;

/// What a token pays for, and so which input label it carries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TokenPurpose {
    /// A first deposit through an intro door.
    Intro,
    /// One private directory lookup.
    Lookup,
}

impl TokenPurpose {
    fn token_label(self) -> &'static [u8] {
        match self {
            TokenPurpose::Intro => INTRO_TOKEN_LABEL,
            TokenPurpose::Lookup => LOOKUP_TOKEN_LABEL,
        }
    }
}

/// The client's state for one element between the request and the answer (VOPRF
/// or POPRF): the blind and the element sent. The blind is what unblinds the
/// answer; it never leaves the device.
#[derive(uniffi::Record)]
pub struct VoprfBlind {
    pub blind: Vec<u8>,
    pub blinded_element: Vec<u8>,
}

fn invalid(reason: impl Into<String>) -> CoreError {
    CoreError::InvalidInput {
        reason: reason.into(),
    }
}

fn malformed(reason: impl Into<String>) -> CoreError {
    CoreError::AnswerMalformed {
        reason: reason.into(),
    }
}

/// A key epoch is a UTC month spelt `YYYYMM`. Bounded years, so that a value in
/// seconds or days is not read as one.
fn require_key_epoch(key_epoch: u32) -> Result<(), CoreError> {
    let (year, month) = (key_epoch / 100, key_epoch % 100);
    if (2024..=9999).contains(&year) && (1..=12).contains(&month) {
        Ok(())
    } else {
        Err(invalid(format!(
            "key epoch {key_epoch} is not a month spelt YYYYMM"
        )))
    }
}

/// RFC 9497 limits an input to 1..=2^16-1 bytes (I2OSP(len, 2)).
fn require_input(input: &[u8]) -> Result<(), CoreError> {
    if input.is_empty() || input.len() > u16::MAX as usize {
        return Err(invalid("a VOPRF input must be 1 to 65535 bytes"));
    }
    Ok(())
}

/// A canonical, non-zero scalar: the only blinds there are.
fn blind_scalar(blind: &[u8]) -> Result<Scalar, CoreError> {
    let bytes = fixed::<VOPRF_SCALAR_BYTES>("VOPRF blind", blind)?;
    let scalar: Option<Scalar> = Scalar::from_canonical_bytes(bytes).into();
    match scalar {
        Some(s) if s != Scalar::ZERO => Ok(s),
        _ => Err(invalid(
            "the VOPRF blind is not a canonical non-zero scalar",
        )),
    }
}

fn blind_with(input: &[u8], blind: Scalar) -> Result<VoprfBlind, CoreError> {
    require_input(input)?;
    let result = VoprfClient::<Ristretto255>::deterministic_blind_unchecked(input, blind)
        .map_err(|_| invalid("the VOPRF input was refused"))?;
    let blinded_element = result.message.serialize().to_vec();
    // RFC 9497 §3.3.1 Blind: an input whose point is the identity is refused
    // (its blinded element would be the identity, which hides nothing).
    if blinded_element.iter().all(|b| *b == 0) {
        return Err(invalid("the VOPRF input hashes to the identity"));
    }
    Ok(VoprfBlind {
        blind: blind.to_bytes().to_vec(),
        blinded_element,
    })
}

fn token_input(purpose: TokenPurpose, key_epoch: u32, nonce: &[u8]) -> Result<Vec<u8>, CoreError> {
    require_key_epoch(key_epoch)?;
    let nonce = fixed::<INTRO_TOKEN_NONCE_BYTES>("token nonce", nonce)?;
    let label = purpose.token_label();
    let mut x = Vec::with_capacity(label.len() + 4 + INTRO_TOKEN_NONCE_BYTES);
    x.extend_from_slice(label);
    x.extend_from_slice(&key_epoch.to_be_bytes());
    x.extend_from_slice(&nonce);
    Ok(x)
}

/// The intro token's input: `x = "anchat-intro-token-v1" ‖ u32be(key_epoch) ‖ t` (57 bytes).
#[uniffi::export]
pub fn intro_token_input(key_epoch: u32, nonce: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    token_input(TokenPurpose::Intro, key_epoch, &nonce)
}

/// `x = "anchat-lookup-token-v1" ‖ u32be(key_epoch) ‖ t` (58 bytes).
#[uniffi::export]
pub fn lookup_token_input(key_epoch: u32, nonce: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    token_input(TokenPurpose::Lookup, key_epoch, &nonce)
}

/// RFC 9497 §3.3.1 Blind, the blind drawn from the core's gated CSPRNG: 64 bytes
/// reduced modulo the group order (bias 2^-252), redrawn in the never-seen case
/// of zero. Throws `RngNotChecked` before the boot-time check.
#[uniffi::export]
pub fn voprf_blind(input: Vec<u8>) -> Result<VoprfBlind, CoreError> {
    rng::require_healthy()?;
    loop {
        let wide = Zeroizing::new(rng::random_array::<64>()?);
        let blind = Scalar::from_bytes_mod_order_wide(&wide);
        if blind != Scalar::ZERO {
            return blind_with(&input, blind);
        }
    }
}

/// Known-answer tests only: the blind is supplied (a canonical non-zero scalar).
#[uniffi::export]
pub fn voprf_blind_derand(input: Vec<u8>, blind: Vec<u8>) -> Result<VoprfBlind, CoreError> {
    blind_with(&input, blind_scalar(&blind)?)
}

/// RFC 9497 §3.3.2 Finalize for a batch: the DLEQ proof is verified against the
/// pinned `public_key` FIRST, over every element of the batch, and only then is
/// any output computed. Each `blinded[i]` must be what `inputs[i]` and `blinds[i]`
/// make (the caller's own state, recomputed: a state that drifted is refused, not
/// finalized into a token nobody can redeem).
///
/// Refusals, each its own fact: `InvalidInput` for the caller's own arguments
/// (lengths, a public key or blind that is not one, a blinded element that is not
/// its input's), `AnswerMalformed` for a server answer that does not decode, and
/// `ProofInvalid` for a well-formed answer whose proof does not verify under the
/// pinned key.
#[uniffi::export]
pub fn voprf_finalize_batch(
    public_key: Vec<u8>,
    inputs: Vec<Vec<u8>>,
    blinds: Vec<Vec<u8>>,
    blinded: Vec<Vec<u8>>,
    evaluated: Vec<Vec<u8>>,
    proof: Vec<u8>,
) -> Result<Vec<Vec<u8>>, CoreError> {
    let n = inputs.len();
    if n == 0 || n > VOPRF_MAX_BATCH {
        return Err(invalid(format!(
            "a VOPRF batch holds 1 to {VOPRF_MAX_BATCH} elements"
        )));
    }
    if blinds.len() != n || blinded.len() != n {
        return Err(invalid(
            "inputs, blinds and blinded elements differ in count",
        ));
    }
    if evaluated.len() != n {
        return Err(malformed(format!(
            "{} evaluated elements for {n} blinded",
            evaluated.len()
        )));
    }
    let pk = <Ristretto255 as Group>::deserialize_elem(&public_key)
        .map_err(|_| invalid("the pinned public key is not a canonical non-identity element"))?;

    let mut clients = Vec::with_capacity(n);
    for i in 0..n {
        let state = blind_with(&inputs[i], blind_scalar(&blinds[i])?)?;
        if state.blinded_element != blinded[i] {
            return Err(invalid(format!(
                "blinded element {i} is not the one its input and blind make"
            )));
        }
        let mut serialized = Zeroizing::new(state.blind.clone());
        serialized.extend_from_slice(&state.blinded_element);
        clients.push(
            VoprfClient::<Ristretto255>::deserialize(&serialized).map_err(|_| {
                CoreError::Internal {
                    reason: "a client state this core built does not deserialize".into(),
                }
            })?,
        );
    }
    let messages = evaluated
        .iter()
        .enumerate()
        .map(|(i, e)| {
            EvaluationElement::<Ristretto255>::deserialize(e).map_err(|_| {
                malformed(format!(
                    "evaluated element {i} is not a canonical non-identity element"
                ))
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    if proof.len() != VOPRF_PROOF_BYTES {
        return Err(malformed(format!(
            "the proof is {} bytes, not 64",
            proof.len()
        )));
    }
    let proof = Proof::<Ristretto255>::deserialize(&proof)
        .map_err(|_| malformed("the proof holds a scalar that is not canonical"))?;

    let outputs = VoprfClient::batch_finalize(&inputs, &clients, &messages, &proof, pk).map_err(
        |e| match e {
            ::voprf::Error::ProofVerification => CoreError::ProofInvalid,
            _ => invalid("the VOPRF batch was refused"),
        },
    )?;
    outputs
        .map(|o| {
            o.map(|y| y.to_vec())
                .map_err(|_| invalid("a VOPRF input was refused at finalize"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::voprf::{BlindedElement, VoprfServer};

    /// A blind / evaluate / finalize round under a random proof, then the same
    /// answer altered: the proof is what stands between a server's answer and an
    /// output (the directory's case).
    #[test]
    fn a_round_finalizes_and_an_altered_proof_is_proof_invalid() {
        crate::rng::health_check().unwrap();
        let seed = [7u8; 32];
        let srv =
            VoprfServer::<Ristretto255>::new_from_seed(&seed, b"anchat-directory-key-v1").unwrap();
        let pk = <Ristretto255 as Group>::serialize_elem(srv.get_public_key()).to_vec();
        let inputs: Vec<Vec<u8>> = (0..3u8).map(|i| vec![i + 1; 9]).collect();
        let states: Vec<VoprfBlind> = inputs
            .iter()
            .map(|x| voprf_blind(x.clone()).unwrap())
            .collect();
        let blinded: Vec<BlindedElement<Ristretto255>> = states
            .iter()
            .map(|s| BlindedElement::deserialize(&s.blinded_element).unwrap())
            .collect();
        let mut rng = CoreRng;
        let prepared: Vec<_> = srv.batch_blind_evaluate_prepare(blinded.iter()).collect();
        let answer = srv
            .batch_blind_evaluate_finish(&mut rng, blinded.iter(), &prepared)
            .unwrap();
        let proof = answer.proof.serialize().to_vec();
        let evaluated: Vec<Vec<u8>> = answer.messages.map(|m| m.serialize().to_vec()).collect();
        let call = |pk: &[u8], proof: &[u8]| {
            voprf_finalize_batch(
                pk.to_vec(),
                inputs.clone(),
                states.iter().map(|s| s.blind.clone()).collect(),
                states.iter().map(|s| s.blinded_element.clone()).collect(),
                evaluated.clone(),
                proof.to_vec(),
            )
        };
        let ys = call(&pk, &proof).unwrap();
        for (x, y) in inputs.iter().zip(&ys) {
            assert_eq!(
                &srv.evaluate(x).unwrap().to_vec(),
                y,
                "finalize == the server's evaluate"
            );
        }
        let mut bad = proof.clone();
        bad[0] ^= 1;
        assert!(matches!(call(&pk, &bad), Err(CoreError::ProofInvalid)));
        let other = VoprfServer::<Ristretto255>::new_from_seed(&seed, b"another key").unwrap();
        let other = <Ristretto255 as Group>::serialize_elem(other.get_public_key()).to_vec();
        assert!(matches!(call(&other, &proof), Err(CoreError::ProofInvalid)));
    }

    #[test]
    fn epochs_are_months() {
        for ok in [202401, 202611, 202612, 999912] {
            assert!(intro_token_input(ok, vec![0; 32]).is_ok(), "{ok}");
        }
        for bad in [202600, 202613, 202312, 20261, 1_730_000_000] {
            assert!(
                matches!(
                    intro_token_input(bad, vec![0; 32]),
                    Err(CoreError::InvalidInput { .. })
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn shapes_are_refused_by_name() {
        assert!(matches!(
            intro_token_input(202611, vec![0; 31]),
            Err(CoreError::InvalidLength { .. })
        ));
        assert!(matches!(
            voprf_blind_derand(vec![], vec![1; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            voprf_blind_derand(vec![1], vec![0; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            voprf_finalize_batch(vec![0; 32], vec![], vec![], vec![], vec![], vec![0; 64]),
            Err(CoreError::InvalidInput { .. })
        ));
    }

    #[test]
    fn the_lookup_input_is_58_bytes_and_not_the_intro_input() {
        let x = lookup_token_input(202611, vec![9; 32]).unwrap();
        assert_eq!(x.len(), LOOKUP_TOKEN_INPUT_BYTES);
        assert_eq!(x.len(), 58);
        assert_eq!(&x[..22], LOOKUP_TOKEN_LABEL);
        assert_eq!(&x[22..26], &202611u32.to_be_bytes());
        assert_ne!(x, intro_token_input(202611, vec![9; 32]).unwrap());
        assert!(matches!(
            lookup_token_input(202613, vec![9; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
    }

    #[test]
    fn the_token_input_is_57_bytes() {
        let x = intro_token_input(202611, vec![9; 32]).unwrap();
        assert_eq!(x.len(), 57);
        assert_eq!(&x[..21], INTRO_TOKEN_LABEL);
        assert_eq!(&x[21..25], &202611u32.to_be_bytes());
    }

    /// The proof's randomness in this test, from the core's own source.
    struct CoreRng;
    impl rand_core::RngCore for CoreRng {
        fn next_u32(&mut self) -> u32 {
            u32::from_le_bytes(crate::rng::random_array::<4>().unwrap())
        }
        fn next_u64(&mut self) -> u64 {
            u64::from_le_bytes(crate::rng::random_array::<8>().unwrap())
        }
        fn fill_bytes(&mut self, dest: &mut [u8]) {
            crate::rng::fill(dest).unwrap()
        }
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
            self.fill_bytes(dest);
            Ok(())
        }
    }
    impl rand_core::CryptoRng for CoreRng {}
}
