//! The blind tokens' client half: RFC 9497 POPRF (mode 0x02), ristretto255-SHA512.
//!
//!
//! Every token family has ONE root key per label (`DeriveKeyPair(seed, root
//! label)`, the server's) and the epoch is the POPRF's public INFO: intro
//! `"anchat-intro-key-v1:" ‖ YYYYMM`, lookup `"anchat-lookup-key-v1:" ‖ YYYYMM`,
//! the group log `"anchat-glog-write-v1:"` / `"anchat-glog-read-v1:" ‖ day`. The
//! app pins the root's public key once per label (the config overlay's `keys/introKeys.json`,
//! `glogKeys.json`) and computes, for the info it chose,
//!
//! ```text
//! tweakedKey = pkS + HashToScalar("Info" ‖ I2OSP(len(info), 2) ‖ info)·G     (RFC 9497 §3.3.3 Blind)
//! ```
//!
//! and every answer's DLEQ proof is verified against THAT key before any output
//! exists: an answer under another root, or the same root under another info,
//! does not verify. So the server cannot evaluate one user under a key of its own
//! (design S4, key consistency), and a month's or a day's key exists the moment
//! its info does, with nothing to pin ahead.
//!
//! Crate: `voprf` 0.5.0 (pinned), `PoprfClient`. Its correctness against the RFC
//! is not taken on trust: `tests/poprf_vectors.rs` runs RFC 9497 Appendix A.1.3
//! verbatim, and the server's independent Go implementation
//! (`serverless/introvoprf/poprf.go`) wrote the token vectors it is held to.
//!
//! The server's evaluation is not exported to the app; it lives in Go. The tests
//! reach the crate's `PoprfServer` directly.

use ::voprf::{EvaluationElement, Group, PoprfClient, Proof, Ristretto255};
use curve25519_dalek::ristretto::RistrettoPoint;
use curve25519_dalek::scalar::Scalar;
use sha2::Sha512;
use zeroize::Zeroizing;

use crate::error::{fixed, CoreError};
use crate::rng;
use crate::voprf::{VoprfBlind, VOPRF_MAX_BATCH, VOPRF_PROOF_BYTES, VOPRF_SCALAR_BYTES};

/// `contextString` of POPRF mode (RFC 9497 §3.1): every DST carries it.
const POPRF_CONTEXT: &[u8] = b"OPRFV1-\x02-ristretto255-SHA512";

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

/// RFC 9497 limits an input to 1..=2^16-1 bytes (I2OSP(len, 2)).
fn require_input(input: &[u8]) -> Result<(), CoreError> {
    if input.is_empty() || input.len() > u16::MAX as usize {
        return Err(invalid("a POPRF input must be 1 to 65535 bytes"));
    }
    Ok(())
}

/// A canonical, non-zero scalar: the only blinds there are.
fn blind_scalar(blind: &[u8]) -> Result<Scalar, CoreError> {
    let bytes = fixed::<VOPRF_SCALAR_BYTES>("POPRF blind", blind)?;
    let scalar: Option<Scalar> = Scalar::from_canonical_bytes(bytes).into();
    match scalar {
        Some(s) if s != Scalar::ZERO => Ok(s),
        _ => Err(invalid(
            "the POPRF blind is not a canonical non-zero scalar",
        )),
    }
}

/// The pinned root public key: a canonical, non-identity ristretto255 element.
fn root_key(public_key: &[u8]) -> Result<RistrettoPoint, CoreError> {
    <Ristretto255 as Group>::deserialize_elem(public_key)
        .map_err(|_| invalid("the pinned public key is not a canonical non-identity element"))
}

/// `tweakedKey = pkS + HashToScalar("Info" ‖ I2OSP(len(info), 2) ‖ info)·G`,
/// refused (InvalidInputError) when it is the identity.
fn tweaked_key(pk: RistrettoPoint, info: &[u8]) -> Result<RistrettoPoint, CoreError> {
    let len = u16::try_from(info.len())
        .map_err(|_| invalid("a POPRF info must be at most 65535 bytes"))?
        .to_be_bytes();
    let m = <Ristretto255 as Group>::hash_to_scalar::<Sha512>(
        &[b"Info", &len, info],
        &[b"HashToScalar-", POPRF_CONTEXT],
    )
    .map_err(|_| CoreError::Internal {
        reason: "HashToScalar refused a framed info".into(),
    })?;
    let tk = <Ristretto255 as Group>::base_elem() * m + pk;
    if bool::from(<Ristretto255 as Group>::is_identity_elem(tk)) {
        return Err(invalid("the info tweaks the pinned key to the identity"));
    }
    Ok(tk)
}

fn blind_with(
    input: &[u8],
    info: &[u8],
    public_key: &[u8],
    blind: Scalar,
) -> Result<VoprfBlind, CoreError> {
    require_input(input)?;
    // RFC 9497 §3.3.3 Blind: the tweaked key first, so an info the pinned key cannot be
    // tweaked by is refused before anything is sent.
    tweaked_key(root_key(public_key)?, info)?;
    let result = PoprfClient::<Ristretto255>::deterministic_blind_unchecked(input, blind)
        .map_err(|_| invalid("the POPRF input was refused"))?;
    let blinded_element = result.message.serialize().to_vec();
    // An input whose point is the identity is refused (its blinded element
    // would be the identity, which hides nothing).
    if blinded_element.iter().all(|b| *b == 0) {
        return Err(invalid("the POPRF input hashes to the identity"));
    }
    Ok(VoprfBlind {
        blind: blind.to_bytes().to_vec(),
        blinded_element,
    })
}

/// RFC 9497 §3.3.3 Blind for the info the caller chose, under the pinned root
/// `public_key`: the blind drawn from the core's gated CSPRNG (64 bytes reduced
/// modulo the group order, bias 2^-252, redrawn in the never-seen case of zero).
/// Refuses (`InvalidInput`) an input outside 1..=65535 bytes, a public key that
/// is not a canonical non-identity element, and an info that tweaks it to the
/// identity. Throws `RngNotChecked` before the boot-time check.
#[uniffi::export]
pub fn poprf_blind(
    input: Vec<u8>,
    info: Vec<u8>,
    public_key: Vec<u8>,
) -> Result<VoprfBlind, CoreError> {
    rng::require_healthy()?;
    loop {
        let wide = Zeroizing::new(rng::random_array::<64>()?);
        let blind = Scalar::from_bytes_mod_order_wide(&wide);
        if blind != Scalar::ZERO {
            return blind_with(&input, &info, &public_key, blind);
        }
    }
}

/// Known-answer tests only: the blind is supplied (a canonical non-zero scalar).
#[uniffi::export]
pub fn poprf_blind_derand(
    input: Vec<u8>,
    info: Vec<u8>,
    public_key: Vec<u8>,
    blind: Vec<u8>,
) -> Result<VoprfBlind, CoreError> {
    blind_with(&input, &info, &public_key, blind_scalar(&blind)?)
}

/// The tweaked key of a pinned root under an info (32 bytes): what every proof
/// for that info is verified against. Exported for the vectors and the specs;
/// `poprf_finalize_batch` computes it itself.
#[uniffi::export]
pub fn poprf_tweaked_key(public_key: Vec<u8>, info: Vec<u8>) -> Result<Vec<u8>, CoreError> {
    let tk = tweaked_key(root_key(&public_key)?, &info)?;
    Ok(<Ristretto255 as Group>::serialize_elem(tk).to_vec())
}

/// RFC 9497 §3.3.3 Finalize for a batch: the DLEQ proof is verified against the
/// tweaked key of the pinned root `public_key` under `info` FIRST, over every
/// element of the batch, and only then is any output computed. Each
/// `blinded[i]` must be what `inputs[i]` and `blinds[i]` make (the caller's own
/// state, recomputed: a state that drifted is refused, not finalized into a
/// token nobody can redeem).
///
/// Refusals, each its own fact: `InvalidInput` for the caller's own arguments
/// (counts, a public key, info or blind that is not one, a blinded element that
/// is not its input's), `AnswerMalformed` for a server answer that does not
/// decode, and `ProofInvalid` for a well-formed answer whose proof does not
/// verify under the tweaked key.
#[uniffi::export]
pub fn poprf_finalize_batch(
    public_key: Vec<u8>,
    info: Vec<u8>,
    inputs: Vec<Vec<u8>>,
    blinds: Vec<Vec<u8>>,
    blinded: Vec<Vec<u8>>,
    evaluated: Vec<Vec<u8>>,
    proof: Vec<u8>,
) -> Result<Vec<Vec<u8>>, CoreError> {
    let n = inputs.len();
    if n == 0 || n > VOPRF_MAX_BATCH {
        return Err(invalid(format!(
            "a POPRF batch holds 1 to {VOPRF_MAX_BATCH} elements"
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
    let pk = root_key(&public_key)?;
    // The crate computes the same tweaked key inside batch_finalize; computing it
    // here refuses an info it cannot tweak by as the caller's fault, by name.
    tweaked_key(pk, &info)?;

    let mut clients = Vec::with_capacity(n);
    for i in 0..n {
        let state = blind_with(&inputs[i], &info, &public_key, blind_scalar(&blinds[i])?)?;
        if state.blinded_element != blinded[i] {
            return Err(invalid(format!(
                "blinded element {i} is not the one its input and blind make"
            )));
        }
        let mut serialized = Zeroizing::new(state.blind.clone());
        serialized.extend_from_slice(&state.blinded_element);
        clients.push(
            PoprfClient::<Ristretto255>::deserialize(&serialized).map_err(|_| {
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

    let outputs = PoprfClient::batch_finalize(
        inputs.iter().map(|x| x.as_slice()),
        &clients,
        &messages,
        &proof,
        pk,
        Some(&info),
    )
    .map_err(|e| match e {
        ::voprf::Error::ProofVerification => CoreError::ProofInvalid,
        _ => invalid("the POPRF batch was refused"),
    })?;
    outputs
        .map(|o| {
            o.map(|y| y.to_vec())
                .map_err(|_| invalid("a POPRF input was refused at finalize"))
        })
        .collect()
}

/// RFC 9497 §3.3.3 Finalize for one element: `poprf_finalize_batch` of one.
#[uniffi::export]
pub fn poprf_finalize(
    public_key: Vec<u8>,
    info: Vec<u8>,
    input: Vec<u8>,
    blind: Vec<u8>,
    blinded: Vec<u8>,
    evaluated: Vec<u8>,
    proof: Vec<u8>,
) -> Result<Vec<u8>, CoreError> {
    let mut out = poprf_finalize_batch(
        public_key,
        info,
        vec![input],
        vec![blind],
        vec![blinded],
        vec![evaluated],
        proof,
    )?;
    Ok(out.remove(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::voprf::{BlindedElement, PoprfServer};

    const SEED: [u8; 32] = [7u8; 32];
    const ROOT_LABEL: &[u8] = b"anchat-intro-root-v1";

    fn server() -> PoprfServer<Ristretto255> {
        PoprfServer::new_from_seed(&SEED, ROOT_LABEL).unwrap()
    }

    fn pk(srv: &PoprfServer<Ristretto255>) -> Vec<u8> {
        <Ristretto255 as Group>::serialize_elem(srv.get_public_key()).to_vec()
    }

    /// A blind / evaluate / finalize round under a random proof, then the same
    /// answer checked under another info and another root, and altered: the
    /// proof against the tweaked key is what stands between an answer and a token.
    #[test]
    fn a_round_finalizes_and_another_info_or_root_is_proof_invalid() {
        crate::rng::health_check().unwrap();
        let srv = server();
        let pk = pk(&srv);
        let info = b"anchat-intro-key-v1:202611".to_vec();
        let inputs: Vec<Vec<u8>> = (0..3u8)
            .map(|i| crate::voprf::intro_token_input(202611, vec![i; 32]).unwrap())
            .collect();
        let states: Vec<VoprfBlind> = inputs
            .iter()
            .map(|x| poprf_blind(x.clone(), info.clone(), pk.clone()).unwrap())
            .collect();
        let blinded: Vec<BlindedElement<Ristretto255>> = states
            .iter()
            .map(|s| BlindedElement::deserialize(&s.blinded_element).unwrap())
            .collect();
        let mut rng = CoreRng;
        let prepared = srv
            .batch_blind_evaluate_prepare(blinded.iter(), Some(&info))
            .unwrap();
        let prepared_elements: Vec<_> = prepared.prepared_evaluation_elements.collect();
        let answer = PoprfServer::batch_blind_evaluate_finish(
            &mut rng,
            blinded.iter(),
            &prepared_elements,
            &prepared.prepared_tweak,
        )
        .unwrap();
        let proof = answer.proof.serialize().to_vec();
        let evaluated: Vec<Vec<u8>> = answer.messages.map(|m| m.serialize().to_vec()).collect();
        let call = |pk: &[u8], info: &[u8], proof: &[u8]| {
            poprf_finalize_batch(
                pk.to_vec(),
                info.to_vec(),
                inputs.clone(),
                states.iter().map(|s| s.blind.clone()).collect(),
                states.iter().map(|s| s.blinded_element.clone()).collect(),
                evaluated.clone(),
                proof.to_vec(),
            )
        };
        let ys = call(&pk, &info, &proof).unwrap();
        for (x, y) in inputs.iter().zip(&ys) {
            assert_eq!(
                &srv.evaluate(x, Some(&info)).unwrap().to_vec(),
                y,
                "finalize == the server's evaluate"
            );
        }
        let single = poprf_finalize(
            pk.clone(),
            info.clone(),
            inputs[0].clone(),
            states[0].blind.clone(),
            states[0].blinded_element.clone(),
            evaluated[0].clone(),
            proof.clone(),
        );
        // One element of a batch proof is not a proof of that element alone.
        assert!(matches!(single, Err(CoreError::ProofInvalid)));
        let mut bad = proof.clone();
        bad[0] ^= 1;
        assert!(matches!(
            call(&pk, &info, &bad),
            Err(CoreError::ProofInvalid)
        ));
        assert!(matches!(
            call(&pk, b"anchat-intro-key-v1:202612", &proof),
            Err(CoreError::ProofInvalid)
        ));
        let other = pk_of_label(b"anchat-lookup-root-v1");
        assert!(matches!(
            call(&other, &info, &proof),
            Err(CoreError::ProofInvalid)
        ));
    }

    fn pk_of_label(label: &[u8]) -> Vec<u8> {
        let s = PoprfServer::<Ristretto255>::new_from_seed(&SEED, label).unwrap();
        <Ristretto255 as Group>::serialize_elem(s.get_public_key()).to_vec()
    }

    #[test]
    fn the_tweaked_key_is_t_times_g() {
        let sk = Scalar::from(0x5eed_u64);
        let pk = <Ristretto255 as Group>::serialize_elem(<Ristretto255 as Group>::base_elem() * sk);
        let info = b"anchat-glog-read-v1:20772";
        let tk = poprf_tweaked_key(pk.to_vec(), info.to_vec()).unwrap();
        let m = <Ristretto255 as Group>::hash_to_scalar::<Sha512>(
            &[b"Info", &(info.len() as u16).to_be_bytes(), info],
            &[b"HashToScalar-", POPRF_CONTEXT],
        )
        .unwrap();
        let want = <Ristretto255 as Group>::base_elem() * (sk + m);
        assert_eq!(tk, <Ristretto255 as Group>::serialize_elem(want).to_vec());
    }

    #[test]
    fn shapes_are_refused_by_name() {
        let pk = pk(&server());
        let info = b"anchat-intro-key-v1:202611".to_vec();
        assert!(matches!(
            poprf_blind_derand(vec![], info.clone(), pk.clone(), vec![1; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            poprf_blind_derand(vec![1], info.clone(), pk.clone(), vec![0; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            poprf_blind_derand(vec![1], info.clone(), vec![0; 32], vec![1; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            poprf_blind_derand(vec![1], vec![0; 65536], pk.clone(), vec![1; 32]),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            poprf_tweaked_key(vec![0; 31], info.clone()),
            Err(CoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            poprf_finalize_batch(pk, info, vec![], vec![], vec![], vec![], vec![0; 64]),
            Err(CoreError::InvalidInput { .. })
        ));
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
