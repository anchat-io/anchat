//! The VOPRF vectors (the directory key's construction): `tests/vectors/voprf.json`,
//! run against the core's exports and, for the server's half, against the `voprf`
//! crate the core is built on. `rfc9497` is RFC 9497 Appendix A.1.2 verbatim: the
//! gate the crate must pass to be used at all. The refusals were written by an
//! implementation outside this crate; the Go server (`serverless/introvoprf`) and
//! the Node addon read the same file. The token families' POPRF is
//! `poprf_vectors.rs`.

use anchat_crypto_core as core;
use serde_json::Value;
use voprf::{BlindedElement, Group, Ristretto255, VoprfServer};

fn h(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn vectors() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/vectors/voprf.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn s(v: &Value, k: &str) -> String {
    v[k].as_str()
        .unwrap_or_else(|| panic!("missing {k}"))
        .to_string()
}

fn hs(v: &Value, k: &str) -> Vec<Vec<u8>> {
    v[k].as_array()
        .unwrap_or_else(|| panic!("missing {k}"))
        .iter()
        .map(|x| h(x.as_str().unwrap()))
        .collect()
}

/// The proof's random scalar r, handed to the crate's server the way it draws one:
/// 64 bytes reduced modulo the order, so `r ‖ 0^32` is r itself.
struct FixedR(Vec<u8>);
impl rand_core::RngCore for FixedR {
    fn next_u32(&mut self) -> u32 {
        unreachable!("the server draws its scalar with fill_bytes")
    }
    fn next_u64(&mut self) -> u64 {
        unreachable!("the server draws its scalar with fill_bytes")
    }
    fn fill_bytes(&mut self, dest: &mut [u8]) {
        assert_eq!(dest.len(), 64, "one wide scalar");
        dest[..32].copy_from_slice(&self.0);
        dest[32..].fill(0);
    }
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
        self.fill_bytes(dest);
        Ok(())
    }
}
impl rand_core::CryptoRng for FixedR {}

/// The crate's server: evaluate a batch under a fixed r, as the vectors state it.
fn evaluate_batch(
    server: &VoprfServer<Ristretto255>,
    blinded: &[Vec<u8>],
    r: &[u8],
) -> (Vec<Vec<u8>>, Vec<u8>) {
    let elements: Vec<BlindedElement<Ristretto255>> = blinded
        .iter()
        .map(|b| BlindedElement::deserialize(b).unwrap())
        .collect();
    let prepared: Vec<_> = server
        .batch_blind_evaluate_prepare(elements.iter())
        .collect();
    let answer = server
        .batch_blind_evaluate_finish(&mut FixedR(r.to_vec()), elements.iter(), &prepared)
        .unwrap();
    let proof = answer.proof.serialize().to_vec();
    (
        answer.messages.map(|m| m.serialize().to_vec()).collect(),
        proof,
    )
}

fn pk_of(server: &VoprfServer<Ristretto255>) -> Vec<u8> {
    <Ristretto255 as Group>::serialize_elem(server.get_public_key()).to_vec()
}

/// MUTATION: the crate's ristretto255 suite, our blind or our finalize drifting
/// from the RFC changes a value the RFC states.
#[test]
fn rfc9497_appendix_a12_verbatim() {
    let f = vectors();
    let rfc = &f["rfc9497"];
    let server =
        VoprfServer::<Ristretto255>::new_from_seed(&h(&s(rfc, "seed")), &h(&s(rfc, "key_info")))
            .unwrap();
    let pk = pk_of(&server);
    assert_eq!(hex(&pk), s(rfc, "pk"), "pkSm");
    for v in rfc["vectors"].as_array().unwrap() {
        let name = s(v, "name");
        let inputs = hs(v, "inputs");
        let blinds = hs(v, "blinds");
        let blinded: Vec<Vec<u8>> = inputs
            .iter()
            .zip(&blinds)
            .map(|(x, b)| {
                core::voprf_blind_derand(x.clone(), b.clone())
                    .unwrap()
                    .blinded_element
            })
            .collect();
        assert_eq!(blinded, hs(v, "blinded"), "{name}: blinded");
        let (evaluated, proof) =
            evaluate_batch(&server, &blinded, &h(&s(v, "proof_random_scalar")));
        assert_eq!(evaluated, hs(v, "evaluated"), "{name}: evaluated");
        assert_eq!(hex(&proof), s(v, "proof"), "{name}: proof");
        // The client's finalize, on the RFC's own answer.
        let outputs = core::voprf_finalize_batch(
            pk.clone(),
            inputs.clone(),
            blinds,
            hs(v, "blinded"),
            hs(v, "evaluated"),
            h(&s(v, "proof")),
        )
        .unwrap();
        assert_eq!(outputs, hs(v, "outputs"), "{name}: outputs");
        for (x, y) in inputs.iter().zip(hs(v, "outputs")) {
            assert_eq!(
                server.evaluate(x).unwrap().to_vec(),
                y,
                "{name}: server evaluate"
            );
        }
    }
}

/// MUTATION: map a failed proof to InvalidInput (or skip the verification), or
/// accept a non-canonical element or scalar, and a refusal changes its name or
/// becomes a token.
#[test]
fn refusals_by_name() {
    let f = vectors();
    let mut seen = 0;
    for r in f["refusals"].as_array().unwrap() {
        let name = s(r, "name");
        let expect = s(r, "expect");
        match s(r, "op").as_str() {
            "blind" => {
                seen += 1;
                // `.err()`: VoprfBlind holds a blind and has no Debug to print it with.
                let err = core::voprf_blind_derand(h(&s(r, "input")), h(&s(r, "blind")))
                    .err()
                    .unwrap_or_else(|| panic!("{name}: blinded"));
                assert!(
                    matches!(err, core::CoreError::InvalidInput { .. }),
                    "{name}: {err:?}"
                );
            }
            "finalize" => {
                seen += 1;
                let got = core::voprf_finalize_batch(
                    h(&s(r, "public_key")),
                    hs(r, "inputs"),
                    hs(r, "blinds"),
                    hs(r, "blinded"),
                    hs(r, "evaluated"),
                    h(&s(r, "proof")),
                );
                match expect.as_str() {
                    "ok" => assert_eq!(got.unwrap(), hs(r, "outputs"), "{name}"),
                    "proof_invalid" => {
                        assert!(
                            matches!(got, Err(core::CoreError::ProofInvalid)),
                            "{name}: {got:?}"
                        )
                    }
                    // The server's answer did not decode: named as the answer's.
                    "answer_malformed" => assert!(
                        matches!(got, Err(core::CoreError::AnswerMalformed { .. })),
                        "{name}: {got:?}"
                    ),
                    // The caller's own state is wrong: never named as the server's.
                    "invalid_input" => assert!(
                        matches!(got, Err(core::CoreError::InvalidInput { .. })),
                        "{name}: {got:?}"
                    ),
                    other => panic!("{name}: unknown expectation {other}"),
                }
            }
            "blind_evaluate" => {
                seen += 1;
                // The server is Go; what the crate can say is that the element the
                // file names as invalid does not decode here either. The batch-size
                // cases are the server's own bound and are Go's to check.
                if expect == "invalid_element" {
                    let blinded = hs(r, "blinded");
                    assert!(
                        blinded
                            .iter()
                            .any(|b| BlindedElement::<Ristretto255>::deserialize(b).is_err()),
                        "{name}: every element decodes"
                    );
                }
            }
            other => panic!("{name}: unknown op {other}"),
        }
    }
    assert!(seen >= 25, "only {seen} refusals read");
}

#[test]
fn a_live_blind_is_fresh_and_finalizes() {
    core::rng_health_check().unwrap();
    let f = vectors();
    let rfc = &f["rfc9497"];
    let server =
        VoprfServer::<Ristretto255>::new_from_seed(&h(&s(rfc, "seed")), &h(&s(rfc, "key_info")))
            .unwrap();
    let v = &rfc["vectors"][0];
    let input = hs(v, "inputs").remove(0);
    let a = core::voprf_blind(input.clone()).unwrap();
    let b = core::voprf_blind(input.clone()).unwrap();
    assert_ne!(a.blind, b.blind);
    assert_ne!(
        a.blinded_element, b.blinded_element,
        "two blinds of one input are unlinkable"
    );
    let (evaluated, proof) = evaluate_batch(
        &server,
        &[a.blinded_element.clone()],
        &h(&s(v, "proof_random_scalar")),
    );
    let y = core::voprf_finalize_batch(
        pk_of(&server),
        vec![input],
        vec![a.blind],
        vec![a.blinded_element],
        evaluated,
        proof,
    )
    .unwrap();
    assert_eq!(
        y[0],
        hs(v, "outputs")[0],
        "an output does not depend on its blind"
    );
}
