//! The token families' POPRF vectors: `tests/vectors/poprf.json`
//! (intro and lookup) and the token half of `tests/vectors/glog-voprf.json` (the
//! group log), run against the core's exports and, for the server's half, against
//! the `voprf` crate's `PoprfServer`. `rfc9497` is RFC 9497 Appendix A.1.3
//! verbatim, all three vectors (the batch of two included): the gate the crate
//! must pass to be used at all. The rest was written by the Go server
//! (`serverless/introvoprf`, vectors_gen_test.go); the Node addon reads the same
//! files.

use anchat_crypto_core as core;
use serde_json::Value;
use voprf::{BlindedElement, Group, PoprfServer, Ristretto255};

fn h(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn file(name: &str) -> Value {
    let path = format!("{}/../../tests/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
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

/// An info as the files spell it: ASCII.
fn info(v: &Value) -> Vec<u8> {
    s(v, "info").into_bytes()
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

/// The crate's server: evaluate a batch under info with a fixed r.
fn evaluate_batch(
    server: &PoprfServer<Ristretto255>,
    blinded: &[Vec<u8>],
    info: &[u8],
    r: &[u8],
) -> (Vec<Vec<u8>>, Vec<u8>) {
    let elements: Vec<BlindedElement<Ristretto255>> = blinded
        .iter()
        .map(|b| BlindedElement::deserialize(b).unwrap())
        .collect();
    let prepared = server
        .batch_blind_evaluate_prepare(elements.iter(), Some(info))
        .unwrap();
    let prepared_elements: Vec<_> = prepared.prepared_evaluation_elements.collect();
    let answer = PoprfServer::batch_blind_evaluate_finish(
        &mut FixedR(r.to_vec()),
        elements.iter(),
        &prepared_elements,
        &prepared.prepared_tweak,
    )
    .unwrap();
    let proof = answer.proof.serialize().to_vec();
    (
        answer.messages.map(|m| m.serialize().to_vec()).collect(),
        proof,
    )
}

fn pk_of(server: &PoprfServer<Ristretto255>) -> Vec<u8> {
    <Ristretto255 as Group>::serialize_elem(server.get_public_key()).to_vec()
}

fn key_id(pk: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex(&Sha256::digest(pk)[..8])
}

/// MUTATION: the crate's POPRF suite, our blind (its tweaked-key check) or our
/// finalize (the info in the proof's key or in the output's hash) drifting from
/// the RFC changes a value the RFC states.
#[test]
fn rfc9497_appendix_a13_verbatim() {
    let f = file("poprf.json");
    let rfc = &f["rfc9497"];
    let server =
        PoprfServer::<Ristretto255>::new_from_seed(&h(&s(rfc, "seed")), &h(&s(rfc, "key_info")))
            .unwrap();
    let pk = pk_of(&server);
    assert_eq!(hex(&pk), s(rfc, "pk"), "pkSm");
    let vectors = rfc["vectors"].as_array().unwrap();
    assert_eq!(vectors.len(), 3, "A.1.3 has three vectors");
    for v in vectors {
        let name = s(v, "name");
        let info = h(&s(v, "info"));
        let inputs = hs(v, "inputs");
        let blinds = hs(v, "blinds");
        let blinded: Vec<Vec<u8>> = inputs
            .iter()
            .zip(&blinds)
            .map(|(x, b)| {
                core::poprf_blind_derand(x.clone(), info.clone(), pk.clone(), b.clone())
                    .unwrap()
                    .blinded_element
            })
            .collect();
        assert_eq!(blinded, hs(v, "blinded"), "{name}: blinded");
        let (evaluated, proof) =
            evaluate_batch(&server, &blinded, &info, &h(&s(v, "proof_random_scalar")));
        assert_eq!(evaluated, hs(v, "evaluated"), "{name}: evaluated");
        assert_eq!(hex(&proof), s(v, "proof"), "{name}: proof");
        // The client's finalize, on the RFC's own answer, verified against the
        // tweaked key the core computes from pkSm and the info.
        let outputs = core::poprf_finalize_batch(
            pk.clone(),
            info.clone(),
            inputs.clone(),
            blinds.clone(),
            hs(v, "blinded"),
            hs(v, "evaluated"),
            h(&s(v, "proof")),
        )
        .unwrap();
        assert_eq!(outputs, hs(v, "outputs"), "{name}: outputs");
        if inputs.len() == 1 {
            let y = core::poprf_finalize(
                pk.clone(),
                info.clone(),
                inputs[0].clone(),
                blinds[0].clone(),
                hs(v, "blinded").remove(0),
                hs(v, "evaluated").remove(0),
                h(&s(v, "proof")),
            )
            .unwrap();
            assert_eq!(y, hs(v, "outputs")[0], "{name}: single finalize");
        }
        for (x, y) in inputs.iter().zip(hs(v, "outputs")) {
            assert_eq!(
                server.evaluate(x, Some(&info)).unwrap().to_vec(),
                y,
                "{name}: server evaluate"
            );
        }
    }
}

#[test]
fn roots_and_tweaked_keys_match_the_vectors() {
    let f = file("poprf.json");
    for r in f["roots"].as_array().unwrap() {
        let server =
            PoprfServer::<Ristretto255>::new_from_seed(&h(&s(r, "seed")), s(r, "label").as_bytes())
                .unwrap();
        assert_eq!(hex(&pk_of(&server)), s(r, "public_key"), "{}", s(r, "name"));
        assert_eq!(key_id(&pk_of(&server)), s(r, "key_id"), "{}", s(r, "name"));
    }
    let root = |family: &str| {
        f["roots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == family)
            .map(|r| h(&s(r, "public_key")))
            .unwrap()
    };
    for i in f["infos"].as_array().unwrap() {
        let tk = core::poprf_tweaked_key(root(&s(i, "family")), info(i)).unwrap();
        assert_eq!(hex(&tk), s(i, "tweaked_key"), "{}", s(i, "info"));
    }
}

/// One whole round of a token vector: the core's input (when the family has an
/// input export), blind, the crate's evaluation, the core's finalize.
fn check_round(v: &Value, name: &str, input: Vec<u8>) {
    let pk = h(&s(v, "public_key"));
    let info = info(v);
    assert_eq!(hex(&input), s(v, "input"), "{name}: input");
    assert_eq!(
        hex(&core::poprf_tweaked_key(pk.clone(), info.clone()).unwrap()),
        s(v, "tweaked_key"),
        "{name}: tweaked key"
    );
    let state =
        core::poprf_blind_derand(input.clone(), info.clone(), pk.clone(), h(&s(v, "blind")))
            .unwrap();
    assert_eq!(
        hex(&state.blinded_element),
        s(v, "blinded"),
        "{name}: blinded"
    );
    let y = core::poprf_finalize(
        pk.clone(),
        info.clone(),
        input,
        state.blind,
        state.blinded_element,
        h(&s(v, "evaluated")),
        h(&s(v, "proof")),
    )
    .unwrap();
    assert_eq!(hex(&y), s(v, "y"), "{name}: y");
    assert_eq!(key_id(&pk), s(v, "key_id"), "{name}: key id");
}

#[test]
fn intro_and_lookup_tokens_match_the_vectors() {
    let f = file("poprf.json");
    let roots: Vec<&Value> = f["roots"].as_array().unwrap().iter().collect();
    for v in f["tokens"].as_array().unwrap() {
        let name = s(v, "name");
        let epoch = v["epoch"].as_u64().unwrap() as u32;
        let input = match s(v, "family").as_str() {
            "intro" => core::intro_token_input(epoch, h(&s(v, "nonce"))).unwrap(),
            "lookup" => core::lookup_token_input(epoch, h(&s(v, "nonce"))).unwrap(),
            other => panic!("{name}: family {other}"),
        };
        check_round(v, &name, input.clone());
        // The crate's server over the family's root gives the same evaluation.
        let label = roots
            .iter()
            .find(|r| r["name"] == v["family"])
            .map(|r| s(r, "label"))
            .unwrap();
        let server =
            PoprfServer::<Ristretto255>::new_from_seed(&h(&s(v, "seed")), label.as_bytes())
                .unwrap();
        let (evaluated, proof) = evaluate_batch(
            &server,
            &[h(&s(v, "blinded"))],
            &info(v),
            &h(&s(v, "proof_random_scalar")),
        );
        assert_eq!(
            hex(&evaluated[0]),
            s(v, "evaluated"),
            "{name}: crate evaluated"
        );
        assert_eq!(hex(&proof), s(v, "proof"), "{name}: crate proof");
        assert_eq!(
            hex(&server.evaluate(&input, Some(&info(v))).unwrap()),
            s(v, "y"),
            "{name}: crate evaluate"
        );
    }
    for v in f["batch"].as_array().unwrap() {
        let name = s(v, "name");
        let epoch = v["epoch"].as_u64().unwrap() as u32;
        let inputs: Vec<Vec<u8>> = hs(v, "nonces")
            .into_iter()
            .map(|t| match s(v, "family").as_str() {
                "intro" => core::intro_token_input(epoch, t).unwrap(),
                _ => core::lookup_token_input(epoch, t).unwrap(),
            })
            .collect();
        assert_eq!(inputs, hs(v, "inputs"), "{name}: inputs");
        assert_eq!(inputs.len(), v["n"].as_u64().unwrap() as usize);
        let ys = core::poprf_finalize_batch(
            h(&s(v, "public_key")),
            info(v),
            inputs,
            hs(v, "blinds"),
            hs(v, "blinded"),
            hs(v, "evaluated"),
            h(&s(v, "proof")),
        )
        .unwrap();
        assert_eq!(ys, hs(v, "ys"), "{name}: ys");
    }
}

#[test]
fn glog_tokens_match_the_vectors() {
    let f = file("glog-voprf.json");
    let seed = h(&s(&f, "seed"));
    for r in f["roots"].as_array().unwrap() {
        let server =
            PoprfServer::<Ristretto255>::new_from_seed(&seed, s(r, "root_label").as_bytes())
                .unwrap();
        assert_eq!(
            hex(&pk_of(&server)),
            s(r, "public_key"),
            "{}",
            s(r, "label")
        );
        assert_eq!(key_id(&pk_of(&server)), s(r, "key_id"));
    }
    let tokens = f["tokens"].as_array().unwrap();
    assert!(tokens.len() >= 8, "glog-voprf.json lost its tokens");
    for v in tokens {
        let label = match s(v, "label").as_str() {
            "write" => "anchat-glog-write-v1",
            "read" => "anchat-glog-read-v1",
            other => panic!("label {other}"),
        };
        let day = v["key_day"].as_u64().unwrap();
        assert_eq!(s(v, "info"), format!("{label}:{day}"), "the day's info");
        let mut input = label.as_bytes().to_vec();
        input.extend_from_slice(&h(&s(v, "nonce")));
        check_round(v, &format!("{label} {day}"), input);
    }
}

/// MUTATION: verify the proof against the root instead of the tweaked key, map a
/// failed proof to InvalidInput, or accept a non-canonical element or scalar,
/// and a refusal changes its name or becomes a token.
#[test]
fn refusals_by_name() {
    let f = file("poprf.json");
    let mut seen = 0;
    for r in f["refusals"].as_array().unwrap() {
        let name = s(r, "name");
        let expect = s(r, "expect");
        match s(r, "op").as_str() {
            "blind" => {
                seen += 1;
                // `.err()`: VoprfBlind holds a blind and has no Debug to print it with.
                let err = core::poprf_blind_derand(
                    h(&s(r, "input")),
                    info(r),
                    h(&s(r, "public_key")),
                    h(&s(r, "blind")),
                )
                .err()
                .unwrap_or_else(|| panic!("{name}: blinded"));
                assert!(
                    matches!(err, core::CoreError::InvalidInput { .. }),
                    "{name}: {err:?}"
                );
            }
            "finalize" => {
                seen += 1;
                let got = core::poprf_finalize_batch(
                    h(&s(r, "public_key")),
                    info(r),
                    hs(r, "inputs"),
                    hs(r, "blinds"),
                    hs(r, "blinded"),
                    hs(r, "evaluated"),
                    h(&s(r, "proof")),
                );
                match expect.as_str() {
                    "ok" => assert_eq!(got.unwrap(), hs(r, "outputs"), "{name}"),
                    "proof_invalid" => assert!(
                        matches!(got, Err(core::CoreError::ProofInvalid)),
                        "{name}: {got:?}"
                    ),
                    "answer_malformed" => assert!(
                        matches!(got, Err(core::CoreError::AnswerMalformed { .. })),
                        "{name}: {got:?}"
                    ),
                    "invalid_input" => assert!(
                        matches!(got, Err(core::CoreError::InvalidInput { .. })),
                        "{name}: {got:?}"
                    ),
                    other => panic!("{name}: unknown expectation {other}"),
                }
            }
            "redeem" => {
                seen += 1;
                let server = PoprfServer::<Ristretto255>::new_from_seed(
                    &h(&s(r, "seed")),
                    s(r, "label").as_bytes(),
                )
                .unwrap();
                let y = server
                    .evaluate(&h(&s(r, "input")), Some(&info(r)))
                    .unwrap()
                    .to_vec();
                assert_eq!(y == h(&s(r, "y")), expect == "ok", "{name}");
            }
            "blind_evaluate" => {
                seen += 1;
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
            "derive" => {
                seen += 1;
                // The seed's length is the server's to refuse (Go, ErrInvalidSeed);
                // the crate takes any seed, so only the file's shape is held here.
                assert_ne!(h(&s(r, "seed")).len(), 32, "{name}");
            }
            other => panic!("{name}: unknown op {other}"),
        }
    }
    assert!(seen >= 35, "only {seen} refusals read");
}

#[test]
fn a_live_blind_is_fresh_and_finalizes() {
    core::rng_health_check().unwrap();
    let f = file("poprf.json");
    let v = &f["tokens"][0];
    let epoch = v["epoch"].as_u64().unwrap() as u32;
    let input = core::intro_token_input(epoch, h(&s(v, "nonce"))).unwrap();
    let pk = h(&s(v, "public_key"));
    let a = core::poprf_blind(input.clone(), info(v), pk.clone()).unwrap();
    let b = core::poprf_blind(input.clone(), info(v), pk.clone()).unwrap();
    assert_ne!(a.blind, b.blind);
    assert_ne!(
        a.blinded_element, b.blinded_element,
        "two blinds of one input are unlinkable"
    );
    let server =
        PoprfServer::<Ristretto255>::new_from_seed(&h(&s(v, "seed")), b"anchat-intro-root-v1")
            .unwrap();
    let (evaluated, proof) = evaluate_batch(
        &server,
        &[a.blinded_element.clone()],
        &info(v),
        &h(&s(v, "proof_random_scalar")),
    );
    let y = core::poprf_finalize(
        pk,
        info(v),
        input,
        a.blind,
        a.blinded_element,
        evaluated[0].clone(),
        proof,
    )
    .unwrap();
    assert_eq!(hex(&y), s(v, "y"), "a token does not depend on its blind");
}
