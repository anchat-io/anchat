//! `tests/vectors/pqxdh.json`, recomputed by a second implementation.
//!
//! The file is written by the TypeScript the app runs (`tests/specs/pqxdh-vectors.test.ts`).
//! Here every pinned value is derived again from the case's fixed inputs and
//! recorded draws, with this crate's primitives, composed from the text of
//! the protocol: the legs, `ikm` and `RK₀`; zero legs refused; the transcript
//! (absent parts as zeros of their size, omission byte); the confirmation (its
//! seal key, `nonce ∥ box`); and the first pair of header keys. Both routes are run: the initiator's (X25519 against published
//! keys, encapsulation with the recorded `m`) and the responder's (its own private
//! halves, decapsulation from the 64-byte seed); both must give every pinned byte.
//!
//! `tests/vectors/suite2-pqxdh.json` (V7) is read the same way:
//! its cases are suite-2 handshakes, whose transcript carries both advertisements
//! (`u16` big-endian, initiator's then responder's) right after the suite byte, and
//! whose header is `pqxdhWire` version 3. Its S9 entry, the sets edited in flight
//! and the responder's three refusals are recomputed from the text too.

mod common;
use common::*;
use serde_json::Value;

fn label(domain: &str) -> &'static [u8] {
    match domain {
        "msg" => b"anchat-pqxdh-msg-v3",
        "call" => b"anchat-pqxdh-call-v3",
        other => panic!("unknown domain {other}"),
    }
}

fn case(name: &str) -> Value {
    case_in("pqxdh.json", name)
}

fn case_in(file: &str, name: &str) -> Value {
    vectors(file)["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == name)
        .unwrap_or_else(|| panic!("no case named {name:?}"))
        .clone()
}

/// What one route derives; both routes must agree on all of it.
struct Derived {
    dh: [Vec<u8>; 3],
    dh4: Option<Vec<u8>>,
    ss_spk: Vec<u8>,
    ss_opk: Option<Vec<u8>>,
}

/// The bytes right after the domain label: the suite, and under suite 2 (step 3) the initiator's and the responder's sets as two big-endian `u16`s.
fn suite_part(c: &Value) -> Vec<u8> {
    let suite = c["suite"].as_u64().unwrap() as u8;
    if c["initiator_suites"].is_null() {
        assert_eq!(suite, 1, "a transcript without sets is suite 1's");
        return vec![suite];
    }
    assert_eq!(suite, 2, "a transcript with sets is suite 2's");
    let i = c["initiator_suites"].as_u64().unwrap() as u16;
    let r = c["responder_suites"].as_u64().unwrap() as u16;
    cat(&[&[suite], &i.to_be_bytes(), &r.to_be_bytes()])
}

/// The transcript, from the protocol's field list.
fn transcript(c: &Value, ct_spk: &[u8], ct_opk: Option<&[u8]>) -> (Vec<u8>, u8) {
    let i = &c["inputs"];
    let has_opk = !i["responder_opk"].is_null();
    let has_pqopk = !i["responder_opk_mlkem"].is_null();
    let opk = if has_opk { hx(&i["responder_opk"], "pub") } else { vec![0; 32] };
    let pqopk = if has_pqopk { hx(&i["responder_opk_mlkem"], "pub") } else { vec![0; 1184] };
    let ct_opk = ct_opk.map(<[u8]>::to_vec).unwrap_or_else(|| vec![0; 1088]);
    let flags = (!has_opk as u8) | ((!has_pqopk as u8) << 1);
    let hash = sha256(&cat(&[
        label(c["domain"].as_str().unwrap()),
        &suite_part(c),
        &hx(&i["initiator_identity"], "pub"),
        &hx(&i["responder_identity"], "pub"),
        &hx(&i["initiator_ephemeral"], "pub"),
        &hx(&i["responder_spk"], "pub"),
        &hx(&i["responder_spk_mlkem"], "pub"),
        &opk,
        &pqopk,
        ct_spk,
        &ct_opk,
        &[flags],
    ]));
    (hash, flags)
}

/// `ikm` = the six LP-framed legs, absent ones as 32 zeros; `RK₀` = HKDF with
/// a 32-zero salt and `label ∥ transcript_hash` as info.
fn root(c: &Value, d: &Derived, th: &[u8]) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let zero = vec![0u8; 32];
    let ikm = cat(&[
        &lp(&d.dh[0]),
        &lp(&d.dh[1]),
        &lp(&d.dh[2]),
        &lp(d.dh4.as_ref().unwrap_or(&zero)),
        &lp(&d.ss_spk),
        &lp(d.ss_opk.as_ref().unwrap_or(&zero)),
    ]);
    let info = cat(&[label(c["domain"].as_str().unwrap()), th]);
    let rk = hkdf(&ikm, &[0u8; 32], &info, 32);
    (ikm, info, rk)
}

fn check(name: &str) {
    check_in("pqxdh.json", name);
}

fn check_in(file: &str, name: &str) {
    let c = case_in(file, name);
    let (i, e) = (&c["inputs"], &c["expect"]);
    let sec = |k: &str| hx(&i[k], "secret");
    for k in ["initiator_identity", "initiator_ephemeral", "responder_identity", "responder_spk", "responder_opk"] {
        if !i[k].is_null() {
            assert_eq!(hex(&x25519_pub(&sec(k))), st(&i[k], "pub"), "{name}: {k} pub");
        }
    }
    for k in ["responder_spk_mlkem", "responder_opk_mlkem"] {
        if !i[k].is_null() {
            assert_eq!(hex(&mlkem_pub(&hx(&i[k], "seed"))), st(&i[k], "pub"), "{name}: {k} pub");
        }
    }
    let has_opk = !i["responder_opk"].is_null();
    assert_eq!(has_opk, !i["responder_opk_mlkem"].is_null(), "{name}: the schema issues the pair together");
    assert_eq!(has_opk, !c["opk_id"].is_null(), "{name}: opk_id present iff an OPK was used");

    // The draws, in the order the file states: m for PQSPK, m for PQOPK, the nonce.
    let dr = draws(&c);
    let kinds: Vec<&str> = dr.iter().map(|(k, _)| k.as_str()).collect();
    let want: &[&str] = if has_opk { &["mlkem_m", "mlkem_m", "nonce24"] } else { &["mlkem_m", "nonce24"] };
    assert_eq!(kinds, want, "{name}: draws");

    // Initiator route.
    let (ct_spk, ss_spk) = encaps(&hx(&i["responder_spk_mlkem"], "pub"), &dr[0].1);
    let opk_enc = has_opk.then(|| encaps(&hx(&i["responder_opk_mlkem"], "pub"), &dr[1].1));
    let pubk = |k: &str| hx(&i[k], "pub");
    let init = Derived {
        dh: [
            agree("DH1", &sec("initiator_ephemeral"), &pubk("responder_spk")),
            agree("DH2", &sec("initiator_identity"), &pubk("responder_spk")),
            agree("DH3", &sec("initiator_ephemeral"), &pubk("responder_identity")),
        ],
        dh4: has_opk.then(|| agree("DH4", &sec("initiator_ephemeral"), &pubk("responder_opk"))),
        ss_spk,
        ss_opk: opk_enc.as_ref().map(|(_, ss)| ss.clone()),
    };
    // Responder route, from the offer the file pins.
    let offer = &e["offer"];
    let ct_opk_offer = (!offer["one_time_prekey_ciphertext"].is_null()).then(|| hx(offer, "one_time_prekey_ciphertext"));
    let resp = Derived {
        dh: [
            agree("DH1", &sec("responder_spk"), &hx(offer, "ephemeral_pub")),
            agree("DH2", &sec("responder_spk"), &hx(offer, "initiator_identity_pub")),
            agree("DH3", &sec("responder_identity"), &hx(offer, "ephemeral_pub")),
        ],
        dh4: has_opk.then(|| agree("DH4", &sec("responder_opk"), &hx(offer, "ephemeral_pub"))),
        ss_spk: decaps(&hx(offer, "signed_prekey_ciphertext"), &hx(&i["responder_spk_mlkem"], "seed")),
        ss_opk: ct_opk_offer.as_ref().map(|ct| decaps(ct, &hx(&i["responder_opk_mlkem"], "seed"))),
    };

    let opt = |v: &Option<Vec<u8>>| v.as_ref().map(|x| hex(x));
    let pinned = |k: &str| e[k].as_str().map(str::to_string);
    for (route, d) in [("initiator", &init), ("responder", &resp)] {
        for (n, leg) in d.dh.iter().enumerate() {
            assert_eq!(hex(leg), st(e, &format!("dh{}", n + 1)), "{name} ({route}): dh{}", n + 1);
        }
        assert_eq!(opt(&d.dh4), pinned("dh4"), "{name} ({route}): dh4");
        assert_eq!(hex(&d.ss_spk), st(e, "ss_spk"), "{name} ({route}): ss_spk");
        assert_eq!(opt(&d.ss_opk), pinned("ss_opk"), "{name} ({route}): ss_opk");
    }
    assert_eq!(hex(&ct_spk), st(e, "ct_spk"), "{name}: ct_spk");
    assert_eq!(opt(&opk_enc.as_ref().map(|(ct, _)| ct.clone())), pinned("ct_opk"), "{name}: ct_opk");

    let (th, flags) = transcript(&c, &ct_spk, opk_enc.as_ref().map(|(ct, _)| ct.as_slice()));
    assert_eq!(hex(&[flags]), st(e, "omission_flags"), "{name}: omission_flags");
    assert_eq!(hex(&th), st(e, "transcript_hash"), "{name}: transcript_hash");
    let (ikm, info, rk) = root(&c, &init, &th);
    assert_eq!(hex(&ikm), st(e, "ikm"), "{name}: ikm");
    assert_eq!(hex(&info), st(e, "info"), "{name}: info");
    assert_eq!(hex(&rk), st(e, "root_key"), "{name}: root_key");
    assert_eq!(root(&c, &resp, &th).2, rk, "{name}: the responder reaches the same RK0");

    // The MAC, the key it travels under, and nonce ∥ box.
    let mac = hmac(&hkdf(&rk, &[], b"anchat-kc-v2", 32), &th);
    assert_eq!(hex(&mac), st(e, "confirmation"), "{name}: confirmation");
    let seal_key = hkdf(&rk, &[], b"anchat-kc-seal-v2", 32);
    assert_eq!(hex(&seal_key), st(e, "confirmation_seal_key"), "{name}: confirmation_seal_key");
    let sealed = seal_with_nonce(&seal_key, &dr[dr.len() - 1].1, &mac);
    assert_eq!(hex(&sealed), st(e, "sealed_confirmation"), "{name}: sealed_confirmation");
    assert_eq!(open_with_nonce(&seal_key, &sealed), Some(mac.clone()), "{name}: the seal opens");
    assert_eq!(open_with_nonce(&hkdf(&rk, &[], b"anchat-kc-v2", 32), &sealed), None, "{name}: not under the MAC key");

    // The first header keys, one per direction.
    assert_eq!(hex(&hkdf(&rk, &[], b"anchat-hk-init-i2r-v2", 32)), st(e, "header_key_i2r"), "{name}: header_key_i2r");
    assert_eq!(hex(&hkdf(&rk, &[], b"anchat-hk-init-r2i-v2", 32)), st(e, "header_key_r2i"), "{name}: header_key_r2i");

    // The offer carries exactly the handshake's public material.
    assert_eq!(offer["suite"], c["suite"], "{name}: offer suite");
    assert_eq!(offer["spk_id"], c["spk_id"], "{name}: offer spk_id");
    assert_eq!(offer["opk_id"], c["opk_id"], "{name}: offer opk_id");
    assert_eq!(st(offer, "initiator_identity_pub"), st(&i["initiator_identity"], "pub"), "{name}: offer IK_i");
    assert_eq!(st(offer, "ephemeral_pub"), st(&i["initiator_ephemeral"], "pub"), "{name}: offer EK");
    assert_eq!(st(offer, "signed_prekey_ciphertext"), hex(&ct_spk), "{name}: offer CT_spk");
    assert_eq!(opt(&ct_opk_offer), pinned("ct_opk"), "{name}: offer CT_opk");
}

#[test]
fn every_case_in_the_file_has_a_test() {
    let names: Vec<String> = vectors("pqxdh.json")["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| st(c, "name"))
        .collect();
    assert_eq!(names, [CASE_OPK, CASE_NO_OPK, CASE_CALL]);
}

const CASE_OPK: &str = "message handshake with a one-time prekey";
const CASE_NO_OPK: &str = "message handshake, one-time prekey pool empty (omission_flags 0b11)";
const CASE_CALL: &str = "call handshake with a one-time prekey (the call domain label)";

#[test]
fn message_handshake_with_a_one_time_prekey() {
    check(CASE_OPK);
}

#[test]
fn message_handshake_one_time_prekey_pool_empty() {
    check(CASE_NO_OPK);
}

#[test]
fn call_handshake_with_a_one_time_prekey() {
    check(CASE_CALL);
}

/// A ciphertext edited in flight changes the transcript, so the responder's
/// root is not the pinned one (implicit rejection gives a secret, never an error).
#[test]
fn message_handshake_with_a_one_time_prekey_refuses_an_edited_ct_spk() {
    let c = case(CASE_OPK);
    let (i, e) = (&c["inputs"], &c["expect"]);
    let mut ct = hx(e, "ct_spk");
    ct[0] ^= 1;
    let ss = decaps(&ct, &hx(&i["responder_spk_mlkem"], "seed"));
    assert_ne!(hex(&ss), st(e, "ss_spk"));
    let (th, _) = transcript(&c, &ct, Some(&hx(e, "ct_opk")));
    assert_ne!(hex(&th), st(e, "transcript_hash"));
}

// ---------------------------------------------------------------------------
// V7: suite 2 (`tests/vectors/suite2-pqxdh.json`)
// ---------------------------------------------------------------------------

const S2_FILE: &str = "suite2-pqxdh.json";
const S2_OPK: &str = "suite 2, message handshake with a one-time prekey, both sides {1, 2}";
const S2_NO_OPK: &str = "suite 2, message handshake, pool empty, initiator {2} and responder {1, 2}";
const S2_CALL: &str = "suite 2, call handshake with a one-time prekey, initiator {1, 2} and responder {2}";

/// The suite-2 parts a suite-1 case does not have: the suite part, the header's
/// version 3 with the initiator's set after the flags, and the offer's set.
fn check_suite2(name: &str) {
    check_in(S2_FILE, name);
    let c = case_in(S2_FILE, name);
    let e = &c["expect"];
    assert_eq!(hex(&suite_part(&c)), st(e, "suite_part"), "{name}: suite_part");
    assert_eq!(e["offer"]["initiator_suites"], c["initiator_suites"], "{name}: the offer carries the set");
    let header = hx(e, "header");
    let set = c["initiator_suites"].as_u64().unwrap() as u16;
    assert_eq!(header[0], 3, "{name}: version 3");
    assert_eq!(header[1], 2, "{name}: suite 2");
    assert_eq!(&header[3..5], &set.to_be_bytes(), "{name}: the set after the flags");
    // Then IK_i, framed, as in version 2.
    assert_eq!(&header[5..9], &32u32.to_be_bytes(), "{name}: IK_i's frame");
    assert_eq!(hex(&header[9..41]), st(&c["inputs"]["initiator_identity"], "pub"), "{name}: IK_i");
}

#[test]
fn suite2_every_case_in_the_file_has_a_test() {
    let names: Vec<String> = vectors(S2_FILE)["cases"].as_array().unwrap().iter().map(|c| st(c, "name")).collect();
    assert_eq!(names, [S2_OPK, S2_NO_OPK, S2_CALL]);
}

#[test]
fn suite2_message_handshake_with_a_one_time_prekey() {
    check_suite2(S2_OPK);
}

#[test]
fn suite2_message_handshake_pool_empty() {
    check_suite2(S2_NO_OPK);
}

#[test]
fn suite2_call_handshake_with_a_one_time_prekey() {
    check_suite2(S2_CALL);
}

/// The first case's secrets under suite 1 (no sets) give another transcript,
/// another root, other first header keys and another session id — computed here
/// from the same legs, so the difference is the transcript's alone.
#[test]
fn suite2_rk0_differs_from_the_suite1_root_of_the_same_secrets() {
    let v = vectors(S2_FILE);
    let s9 = &v["s9"];
    let mut c = case_in(S2_FILE, S2_OPK);
    assert_eq!(st(s9, "case"), S2_OPK);
    let e = c["expect"].clone();
    let ct_opk = hx(&e, "ct_opk");
    c["suite"] = 1.into();
    c["initiator_suites"] = Value::Null;
    let (th1, _) = transcript(&c, &hx(&e, "ct_spk"), Some(&ct_opk));
    let ikm = hx(&e, "ikm");
    let info1 = cat(&[label("msg"), &th1]);
    let rk1 = hkdf(&ikm, &[0u8; 32], &info1, 32);
    let one = &s9["suite1"];
    assert_eq!(hex(&th1), st(one, "transcript_hash"), "suite 1's transcript of the same handshake");
    assert_eq!(hex(&rk1), st(one, "root_key"), "suite 1's root of the same secrets");
    assert_eq!(hex(&hkdf(&rk1, &[], b"anchat-hk-init-i2r-v2", 32)), st(one, "header_key_i2r"));
    assert_eq!(hex(&hkdf(&rk1, &[], b"anchat-hk-init-r2i-v2", 32)), st(one, "header_key_r2i"));
    let two = &s9["suite2"];
    assert_eq!(st(two, "root_key"), st(&e, "root_key"));
    for k in ["transcript_hash", "root_key", "header_key_i2r", "header_key_r2i", "session_id"] {
        assert_ne!(st(one, k), st(two, k), "S9: {k} must differ between the suites");
    }
}

/// A set edited in flight changes the transcript of the side that read it, so its
/// root is not the pinned one, and is the file's.
#[test]
fn suite2_a_set_edited_in_flight_gives_another_root() {
    let v = vectors(S2_FILE);
    let base = case_in(S2_FILE, S2_OPK);
    let e = &base["expect"];
    for ed in v["edited_in_flight"].as_array().unwrap() {
        let mut c = base.clone();
        let field = st(ed, "edit");
        c[field.as_str()] = ed["value"].clone();
        let (th, _) = transcript(&c, &hx(e, "ct_spk"), Some(&hx(e, "ct_opk")));
        let rk = hkdf(&hx(e, "ikm"), &[0u8; 32], &cat(&[label("msg"), &th]), 32);
        assert_eq!(hex(&rk), st(ed, "root_key"), "{field}: the edited side's root");
        assert_ne!(hex(&rk), st(e, "root_key"), "{field}: another root");
    }
}

/// The responder's suite check, from the text: accepted now, the highest common suite (sets only
/// under suite 2), not below the floor — in that order; each row is its refusal.
#[test]
fn suite2_the_responders_three_refusals() {
    let highest = |bits: u64| (1..=16u64).rev().find(|n| bits & (1 << (n - 1)) != 0);
    let v = vectors(S2_FILE);
    let rows = v["refusals"].as_array().unwrap();
    let mut seen = std::collections::BTreeSet::new();
    for r in rows {
        let suite = r["offer_suite"].as_u64().unwrap();
        let accepted = r["accepted"].as_u64().unwrap();
        let floor = r["floor"].as_u64().unwrap();
        let responder = r["responder_suites"].as_u64().unwrap();
        let verdict = if accepted & (1 << (suite - 1)) == 0 {
            "suite-not-accepted"
        } else if suite == 2 && highest(r["initiator_suites"].as_u64().unwrap() & responder) != Some(suite) {
            "suite-not-highest"
        } else if suite < floor {
            "suite-below-floor"
        } else {
            "accepted"
        };
        assert_eq!(verdict, st(r, "reason"), "{}", st(r, "name"));
        seen.insert(verdict);
    }
    assert_eq!(seen.len(), 3, "every refusal has a row");
}
