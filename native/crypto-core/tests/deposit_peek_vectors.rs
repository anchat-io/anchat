//! `deposit_peek`, the Rust port of the TS deposit opener, held to
//! `tests/vectors/deposit-peek.json`. The TS spec
//! `tests/specs/deposit-peek-vectors.test.ts` writes the file from `sealDepositWith`
//! and checks `openDeposit` against it; this reads the same file and asks the
//! port for the same answers, refusal by name.

use anchat_crypto_core::{deposit_peek, DeliveryRingKey, DepositPeekError};
use base64::Engine;

fn h(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn load() -> serde_json::Value {
    let path = format!(
        "{}/../../tests/vectors/deposit-peek.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn ring_key(v: &serde_json::Value) -> DeliveryRingKey {
    DeliveryRingKey {
        key_id: h(v["key_id"].as_str().unwrap()),
        x25519_secret: h(v["x25519_secret"].as_str().unwrap()),
        mlkem_seed: h(v["mlkem_seed"].as_str().unwrap()),
    }
}

/// The name the vectors spell a refusal with (the TS names).
fn refusal_name(e: &DepositPeekError) -> String {
    use DepositPeekError::*;
    match e {
        MailboxIdInvalid => "mailbox_id_invalid",
        RingKeyMalformed { .. } => "ring_key_malformed",
        MalformedSize { .. } => "DEPOSIT_MALFORMED:size",
        MalformedVersion { .. } => "DEPOSIT_MALFORMED:version",
        SuiteMissing => "no_suite",
        SuiteUnsupported { .. } => "unsupported_suite",
        KeyUnknown => "DEPOSIT_KEY_UNKNOWN",
        Unopenable => "DEPOSIT_UNOPENABLE",
        PadLength { .. } => "pad-length",
        PadNotZero { .. } => "pad-not-zero",
        PadClass { .. } => "pad-class",
        KindUnknown { .. } => "DEPOSIT_KIND_UNKNOWN",
        TellUnknown => "DEPOSIT_TELL_UNKNOWN",
        KindMismatch { .. } => "DEPOSIT_KIND_MISMATCH",
        HintMalformed => "DEPOSIT_HINT_MALFORMED",
        GroupPayloadMalformed => "GROUP_PAYLOAD_MALFORMED",
    }
    .to_string()
}

/// A case's deposit: its own bytes, or its base with the edits laid on.
fn resolve(c: &serde_json::Value, done: &std::collections::HashMap<String, Vec<u8>>) -> Vec<u8> {
    if let Some(d) = c.get("deposit").and_then(|d| d.as_str()) {
        return base64::engine::general_purpose::STANDARD.decode(d).unwrap();
    }
    let base = &done[c["from"].as_str().unwrap()];
    let len = c
        .get("length")
        .and_then(|l| l.as_u64())
        .map_or(base.len(), |l| l as usize);
    let mut out = vec![0u8; len];
    let n = base.len().min(len);
    out[..n].copy_from_slice(&base[..n]);
    for e in c
        .get("edits")
        .and_then(|e| e.as_array())
        .into_iter()
        .flatten()
    {
        let at = e["at"].as_u64().unwrap() as usize;
        let bytes = h(e["hex"].as_str().unwrap());
        out[at..at + bytes.len()].copy_from_slice(&bytes);
    }
    out
}

#[test]
fn the_port_answers_what_the_ts_opener_answers() {
    let v = load();
    let constants = &v["constants"];
    assert_eq!(constants["wire_version"], 2);
    assert_eq!(constants["header_bytes"], 1150);
    // The class of the suite new sessions use, from the one source of the sizes.
    assert_eq!(constants["class_bytes"], facts_deposit_class_bytes());
    assert_eq!(constants["max_classes"], 8);

    let keys = &v["keys"];
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 90, "every kind, every tell, every refusal");
    let mut done = std::collections::HashMap::new();
    let (mut oks, mut refusals) = (0, 0);

    for c in cases {
        let name = c["name"].as_str().unwrap().to_string();
        let deposit = resolve(c, &done);
        done.insert(name.clone(), deposit.clone());
        let ring: Vec<DeliveryRingKey> = c["ring"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| match r.as_str() {
                Some(key) => ring_key(&keys[key]),
                None => ring_key(r),
            })
            .collect();
        let got = deposit_peek(deposit, c["mailbox_id"].as_str().unwrap().to_string(), ring);
        let expect = &c["expect"];
        match (&got, expect.get("ok"), expect.get("refusal")) {
            (Ok(p), Some(ok), None) => {
                oks += 1;
                assert_eq!(p.kind as u64, ok["kind"].as_u64().unwrap(), "{name}: kind");
                assert_eq!(p.tell as u64, ok["tell"].as_u64().unwrap(), "{name}: tell");
                assert_eq!(
                    p.sender_user_id,
                    ok["sender_user_id"].as_str().unwrap(),
                    "{name}: sender"
                );
                assert_eq!(
                    p.sender_device_id,
                    ok["sender_device_id"].as_str().unwrap(),
                    "{name}: device"
                );
                assert_eq!(
                    p.group_id,
                    ok["group_id"].as_str().unwrap(),
                    "{name}: group id"
                );
                // A group deposit names its group; a DM, a call, an intro and a decoy name none.
                assert_eq!(
                    p.group_id.is_empty(),
                    p.kind != 0x20,
                    "{name}: who has a group"
                );
            }
            (Err(e), None, Some(r)) => {
                refusals += 1;
                assert_eq!(refusal_name(e), r.as_str().unwrap(), "{name}: {e}");
            }
            _ => panic!("{name}: the port answered {got:?}, the vector says {expect}"),
        }
    }
    assert!(
        oks >= 24 && refusals >= 80,
        "{oks} answers, {refusals} refusals"
    );
}

/// What the TS opener cannot be asked, because it derives a pair's id from its
/// keys: a ring entry whose id is not the id of its keys, or not an id.
#[test]
fn a_ring_entry_is_judged_as_the_port_holds_it() {
    let v = load();
    let case = &v["cases"][0];
    let deposit = base64::engine::general_purpose::STANDARD
        .decode(case["deposit"].as_str().unwrap())
        .unwrap();
    let mailbox = case["mailbox_id"].as_str().unwrap().to_string();
    let current = &v["keys"]["current"];

    // The right id on other keys: the id picks the entry, the box then refuses.
    let wrong_keys = DeliveryRingKey {
        x25519_secret: vec![0x99; 32],
        ..ring_key(current)
    };
    assert_eq!(
        deposit_peek(deposit.clone(), mailbox.clone(), vec![wrong_keys]).unwrap_err(),
        DepositPeekError::Unopenable
    );
    // An id of three bytes is no ring entry, whatever the deposit.
    let short_id = DeliveryRingKey {
        key_id: vec![1, 2, 3],
        ..ring_key(current)
    };
    assert!(matches!(
        deposit_peek(deposit.clone(), mailbox.clone(), vec![short_id]).unwrap_err(),
        DepositPeekError::RingKeyMalformed {
            expected: 4,
            got: 3,
            ..
        }
    ));
    // The ring's shape is judged before anything else of the call, as the TS pair is
    // built before the opener runs: a bad entry beside a bad mailbox id is the entry.
    let bad = DeliveryRingKey {
        mlkem_seed: vec![0; 63],
        ..ring_key(current)
    };
    assert!(matches!(
        deposit_peek(deposit, "nope".into(), vec![bad]).unwrap_err(),
        DepositPeekError::RingKeyMalformed {
            expected: 64,
            got: 63,
            ..
        }
    ));
}

/// `depositClassBytes[depositSuite]` of `src/data/crypto/v2/wireSizes.json`: the number the
/// codegen writes into `wire_sizes_gen.rs`, `wireSizes.gen.ts` and `wiresizes_gen.go`.
fn facts_deposit_class_bytes() -> u64 {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../src/data/crypto/v2/wireSizes.json");
    let facts: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("wireSizes.json")).unwrap();
    let suite = facts["depositSuite"].as_u64().unwrap().to_string();
    facts["depositClassBytes"][suite.as_str()].as_u64().unwrap()
}
