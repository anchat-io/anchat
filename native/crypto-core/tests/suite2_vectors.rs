//! Suite 2's core primitives against their vectors. The files are written by `tests/scripts/suite2-vectors.mjs` from
//! implementations other than this crate (an independent Reed-Solomon,
//! `@noble/post-quantum`, OpenSSL); Jest runs the same files through the Node
//! binding (`tests/specs/suite2-core-vectors.test.ts`).
//!
//! - V1 `suite2-erasure.json`: `rs_encode` / `rs_decode`;
//! - V2 `suite2-mlkem-incremental.json`: `mlkem768_split_key_from_seed`,
//!   `mlkem768_encapsulate1_derand`, `mlkem768_encapsulate2`, `mlkem768_decapsulate_parts`;
//! - V3 `suite2-epoch.json` and V4 `suite2-root.json`: the epoch derivation and the
//!   suite-2 root turn, composed from this crate's SHA-256, HKDF and HMAC as the
//!   protocol writes them.

mod common;
use anchat_crypto_core as core;
use common::*;
use serde_json::Value;

fn rows<'a>(v: &'a Value, k: &str) -> &'a Vec<Value> {
    v[k].as_array()
        .unwrap_or_else(|| panic!("missing array {k}"))
}

fn n(v: &Value, k: &str) -> u64 {
    v[k].as_u64()
        .unwrap_or_else(|| panic!("missing number {k}"))
}

// --- V1 ----------------------------------------------------------------------

fn codeword(v: &Value) -> core::RsCodeword {
    core::RsCodeword {
        index: n(v, "index") as u16,
        chunk: hx(v, "chunk"),
    }
}

#[test]
fn v1_encodes_every_codeword_of_the_three_streams() {
    let file = vectors("suite2-erasure.json");
    assert_eq!(n(&file, "polynomial"), 0x1_100B);
    for s in rows(&file, "streams") {
        let data = hx(s, "data");
        for c in rows(s, "codewords") {
            let w = codeword(c);
            assert_eq!(
                hex(&core::rs_encode(data.clone(), w.index).unwrap()),
                hex(&w.chunk),
                "{} codeword {}",
                st(s, "name"),
                w.index
            );
        }
    }
}

#[test]
fn v1_decodes_from_every_listed_index_set() {
    let file = vectors("suite2-erasure.json");
    for s in rows(&file, "streams") {
        let k = n(s, "k") as u32;
        let words = rows(s, "codewords");
        for set in rows(s, "decodes") {
            let picked: Vec<core::RsCodeword> = set
                .as_array()
                .unwrap()
                .iter()
                .map(|i| codeword(words.iter().find(|c| c["index"] == *i).unwrap()))
                .collect();
            assert_eq!(
                hex(&core::rs_decode(k, picked).unwrap()),
                st(s, "data"),
                "{} {set}",
                st(s, "name")
            );
        }
    }
}

#[test]
fn v1_refuses_what_does_not_decode() {
    for r in rows(&vectors("suite2-erasure.json"), "refusals") {
        let words = rows(r, "codewords").iter().map(codeword).collect();
        assert!(
            core::rs_decode(n(r, "k") as u32, words).is_err(),
            "{}",
            st(r, "name")
        );
    }
}

// --- V2 ----------------------------------------------------------------------

/// The two halves under the row's `m`, checked against the row: `c1`, `c2`, `K`.
fn halves(c: &Value) -> core::MlKemSecondHalf {
    let name = st(c, "name");
    let c1 = core::mlkem768_encapsulate1_derand(hx(c, "header"), hx(c, "m")).unwrap();
    assert_eq!(hex(&c1), st(c, "c1"), "{name}: c1");
    let second =
        core::mlkem768_encapsulate2(hx(c, "header"), hx(c, "vector"), hx(c, "m"), c1).unwrap();
    assert_eq!(hex(&second.c2), st(c, "c2"), "{name}: c2");
    assert_eq!(
        hex(&second.shared_secret),
        st(c, "shared_secret"),
        "{name}: K"
    );
    second
}

#[test]
fn v2_the_halves_are_fips_203_encapsulation_on_fixed_seeds() {
    let cases = rows(&vectors("suite2-mlkem-incremental.json"), "cases").clone();
    assert!(cases.len() >= 27, "the KAT seeds and the fixed seeds");
    for c in &cases {
        let name = st(c, "name");
        let seed = hx(c, "seed");
        let split = core::mlkem768_split_key_from_seed(seed.clone()).unwrap();
        assert_eq!(hex(&split.header), st(c, "header"), "{name}: header");
        assert_eq!(hex(&split.vector), st(c, "vector"), "{name}: vector");
        let second = halves(c);
        let decaps = |c1: Vec<u8>, c2: Vec<u8>| {
            hex(&core::mlkem768_decapsulate_parts(c1, c2, seed.clone()).unwrap())
        };
        assert_eq!(
            decaps(hx(c, "c1"), second.c2.clone()),
            st(c, "shared_secret"),
            "{name}: decaps"
        );
        assert_eq!(
            decaps(hx(c, "c1_flipped_at_0"), hx(c, "c2")),
            st(c, "implicit_rejection_c1"),
            "{name}: implicit rejection, c1"
        );
        assert_eq!(
            decaps(hx(c, "c1"), hx(c, "c2_flipped_at_0")),
            st(c, "implicit_rejection_c2"),
            "{name}: implicit rejection, c2"
        );
    }
}

#[test]
fn v2_the_halves_are_the_acvp_encapsulations_and_the_q_minus_1_key() {
    let file = vectors("suite2-mlkem-incremental.json");
    for c in rows(&file, "acvp_encapsulation")
        .iter()
        .chain(rows(&file, "accepted"))
    {
        halves(c);
    }
}

#[test]
fn v2_the_second_half_refuses_a_key_or_a_c1_it_cannot_trust_by_name() {
    for r in rows(&vectors("suite2-mlkem-incremental.json"), "refusals") {
        let err =
            core::mlkem768_encapsulate2(hx(r, "header"), hx(r, "vector"), hx(r, "m"), hx(r, "c1"))
                .err()
                .unwrap_or_else(|| panic!("{}: accepted", st(r, "name")));
        let got = match err {
            core::CoreError::PqEkMismatch => "PqEkMismatch",
            core::CoreError::PqEkInvalid => "PqEkInvalid",
            core::CoreError::PqC1Mismatch => "PqC1Mismatch",
            core::CoreError::InvalidInput { .. } => "InvalidInput",
            other => panic!("{}: {other:?}", st(r, "name")),
        };
        assert_eq!(got, st(r, "error"), "{}", st(r, "name"));
    }
}

/// The labels are the protocol's, not whatever a regenerated file says.
#[test]
fn v3_v4_the_labels_are_the_designs() {
    let epoch = vectors("suite2-epoch.json");
    assert_eq!(
        st(&epoch["labels"], "transcript"),
        "anchat-pq-epoch-transcript-v1"
    );
    assert_eq!(st(&epoch["labels"], "secret"), "anchat-pq-epoch-v1");
    assert_eq!(st(&epoch["labels"], "mac"), "anchat-pq-epoch-mac-v1");
    let root = vectors("suite2-root.json");
    assert_eq!(st(&root["labels"], "suite2"), "anchat-root-ratchet-s2-v1");
    assert_eq!(st(&root["labels"], "suite1"), "anchat-root-ratchet-v2");
}

// --- V3 ----------------------------------------------------------------------

/// The epoch derivation, composed from this crate's primitives.
fn epoch_of(v: &Value, labels: &Value) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let transcript = cat(&[
        st(labels, "transcript").as_bytes(),
        &hx(v, "session_id"),
        &(n(v, "epoch") as u32).to_be_bytes(),
        &hx(v, "rho"),
        &hx(v, "ek_hash"),
        &hx(v, "c1"),
        &hx(v, "c2"),
    ]);
    let h = core::sha256(transcript);
    let k = hx(v, "k");
    let s = hkdf(
        &k,
        &[0; 32],
        &cat(&[st(labels, "secret").as_bytes(), &h]),
        32,
    );
    let mac_key = hkdf(&k, &[0; 32], st(labels, "mac").as_bytes(), 32);
    let mac = core::hmac_sha256(mac_key, h.clone());
    (h, s, mac)
}

#[test]
fn v3_the_epoch_secret_and_its_confirmation() {
    let file = vectors("suite2-epoch.json");
    let labels = &file["labels"];
    let base = &file["base"];
    let (h, s, mac) = epoch_of(base, labels);
    assert_eq!(
        (hex(&h), hex(&s), hex(&mac)),
        (
            st(base, "transcript_hash"),
            st(base, "epoch_secret"),
            st(base, "mac")
        )
    );
    for v in rows(&file, "variants") {
        let name = st(v, "name");
        let (vh, vs, vmac) = epoch_of(v, labels);
        assert_eq!(
            (hex(&vh), hex(&vs), hex(&vmac)),
            (
                st(v, "transcript_hash"),
                st(v, "epoch_secret"),
                st(v, "mac")
            ),
            "{name}"
        );
        // H_e is a function of the transcript, not of K.
        assert_eq!(vh == h, st(v, "changed") == "K", "{name}: H_e");
        assert_ne!(vs, s, "{name}: s_e");
        assert_ne!(vmac, mac, "{name}: mac_e");
    }
}

// --- V4 ----------------------------------------------------------------------

#[test]
fn v4_the_suite_2_root_turn() {
    let file = vectors("suite2-root.json");
    let labels = &file["labels"];
    let mut roots = Vec::new();
    for c in rows(&file, "cases") {
        let name = st(c, "name");
        let ikm = cat(&[&lp(&hx(c, "dh_out")), &lp(&hx(c, "x"))]);
        let epoch = n(c, "mix_epoch") as u32;
        let info = cat(&[st(labels, "suite2").as_bytes(), &epoch.to_be_bytes()]);
        let out = hkdf(&ikm, &hx(c, "root_key_in"), &info, 96);
        let want = &c["out"];
        assert_eq!(hex(&out[..32]), st(want, "root_key"), "{name}: RK'");
        assert_eq!(hex(&out[32..64]), st(want, "chain_key"), "{name}: CK");
        assert_eq!(hex(&out[64..]), st(want, "next_header_key"), "{name}: NHK");
        if epoch == 0 {
            assert_eq!(
                hx(c, "x"),
                vec![0u8; 32],
                "{name}: nothing mixed is the zero block"
            );
        }
        // Suite 1's label over the same bytes is another derivation.
        let s1 = hkdf(
            &ikm,
            &hx(c, "root_key_in"),
            st(labels, "suite1").as_bytes(),
            96,
        );
        assert_eq!(
            hex(&s1[..32]),
            st(&c["suite1_out"], "root_key"),
            "{name}: suite 1"
        );
        assert_ne!(s1, out, "{name}: suite 1's turn is not suite 2's");
        roots.push(hex(&out[..32]));
    }
    let distinct: std::collections::HashSet<_> = roots.iter().collect();
    assert_eq!(
        distinct.len(),
        roots.len(),
        "each mix_epoch is its own derivation"
    );
}
