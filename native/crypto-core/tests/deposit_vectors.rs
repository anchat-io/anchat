//! The sealed deposit wire and sender certificate, read by a second implementation: `tests/vectors/deposit.json` and
//! `tests/vectors/sender-cert.json`, written by the TS specs
//! (`tests/specs/deposit.test.ts`, `tests/specs/sender-cert.test.ts`).
//!
//! For every `seal` case this file derives the deposit key from the primitives
//! alone — the X25519 exchange from both sides, the ML-KEM encapsulation from
//! its randomness and its decapsulation from the recipient's seed, the
//! length-framed ikm and info, HKDF-SHA-256 — seals the padded plaintext
//! again and compares it with the vector, and opens the vector's box with the
//! key it derived. So the KDF bytes agree across implementations, not merely
//! with themselves. For every certificate it checks `verify_strict` of the
//! signature over the body.

use anchat_crypto_core as core;
use base64::Engine;
use sha2::{Digest, Sha256};

fn h(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn s(v: &serde_json::Value, k: &str) -> String {
    v[k].as_str().unwrap_or_else(|| panic!("missing {k}")).to_string()
}

fn load(name: &str) -> serde_json::Value {
    let path = format!("{}/../../tests/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// One canonical field (`canonical.ts`): `u32be(len) ‖ bytes`.
enum F<'a> {
    B(&'a [u8]),
    S(&'a str),
    N(u64),
}

fn canonical(fields: &[F]) -> Vec<u8> {
    let mut out = Vec::new();
    for f in fields {
        let owned;
        let body: &[u8] = match f {
            F::B(b) => b,
            F::S(s) => s.as_bytes(),
            F::N(n) => {
                owned = n.to_string();
                owned.as_bytes()
            }
        };
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(body);
    }
    out
}

/// The body pattern of the size-edge cases (`bodyFor` in the TS spec).
fn pattern_body(kind: u64, length: usize) -> Vec<u8> {
    if length == 0 {
        return Vec::new();
    }
    let mut b = vec![0u8; length];
    b[0] = (kind & 0x0f) as u8;
    for (i, x) in b.iter_mut().enumerate().skip(1) {
        *x = ((i as u64 * 7 + kind) & 0xff) as u8;
    }
    b
}

#[test]
fn deposit_seal_vectors_agree_byte_for_byte() {
    let v = load("deposit.json");
    let constants = &v["constants"];
    let header = constants["header_bytes"].as_u64().unwrap() as usize;
    let class = constants["class_bytes"].as_u64().unwrap() as usize;
    let max_classes = constants["max_classes"].as_u64().unwrap() as usize;
    assert_eq!(header, 1 + 1 + 4 + 32 + 1088 + 24);
    let cases = v["seal"].as_array().unwrap();
    assert!(cases.len() >= 10, "every kind, both edges and K_MAX");
    let wire_version = constants["wire_version"].as_u64().unwrap();
    assert_eq!(wire_version, 2, "the wire with the tell in its plaintext");
    let mut tells = std::collections::BTreeSet::new();

    for c in cases {
        let name = s(c, "name");
        let r = &c["recipient"];
        let x_secret = h(&s(r, "x25519_secret"));
        let x_pub = h(&s(r, "x25519_pub"));
        let m_seed = h(&s(r, "mlkem_seed"));
        let m_pub = h(&s(r, "mlkem_pub"));
        assert_eq!(core::x25519_public_key(x_secret.clone()).unwrap(), x_pub, "{name}: x25519 pub");
        assert_eq!(core::mlkem768_public_key_from_seed(m_seed.clone()).unwrap(), m_pub, "{name}: mlkem pub");
        let suite = c["suite"].as_u64().unwrap();

        // The recipient's commitment and the id the header carries.
        let keys_hash = Sha256::digest(canonical(&[
            F::S("anchat-delivery-keys-v1"),
            F::N(suite),
            F::B(&x_pub),
            F::B(&m_pub),
        ]));
        let key_id = &keys_hash[..4];
        assert_eq!(hex(key_id), s(&c["expect"], "key_id"), "{name}: key id");

        // The KEM, both halves, from both sides.
        let eph_secret = h(&s(c, "eph_x25519_secret"));
        let eph_pub = core::x25519_public_key(eph_secret.clone()).unwrap();
        let x_ss = core::x25519_shared_secret(eph_secret, x_pub.clone()).unwrap();
        assert_eq!(x_ss, core::x25519_shared_secret(x_secret.clone(), eph_pub.clone()).unwrap(), "{name}: dh");
        assert_ne!(x_ss, vec![0u8; 32], "{name}: a degenerate exchange is never sealed");
        let enc = core::mlkem768_encapsulate_derand(m_pub.clone(), h(&s(c, "mlkem_encaps_m"))).unwrap();
        let m_ss = core::mlkem768_decapsulate_with_seed(enc.ciphertext.clone(), m_seed).unwrap();
        assert_eq!(m_ss, enc.shared_secret, "{name}: ml-kem");

        // ikm, info, key.
        let mailbox = s(c, "mailbox_id");
        let info = canonical(&[
            F::S("anchat-deposit-v1"),
            F::N(suite),
            F::N(wire_version),
            F::B(key_id),
            F::B(&eph_pub),
            F::B(&enc.ciphertext),
            F::S(&mailbox),
            F::B(&x_pub),
            F::B(&m_pub),
        ]);
        assert_eq!(hex(&info), s(&c["expect"], "info"), "{name}: info");
        let ikm = canonical(&[F::B(&x_ss), F::B(&m_ss)]);
        let key = core::hkdf_sha256(ikm, Vec::new(), info, 32).unwrap();
        assert_eq!(hex(&key), s(&c["expect"], "key"), "{name}: key");

        // The padded plaintext, built here from the case's fields.
        let kind = c["kind"].as_u64().unwrap();
        let body = match c.get("body").and_then(|b| b.as_str()) {
            Some(b) => h(b),
            None => pattern_body(kind, c["body_pattern_length"].as_u64().unwrap() as usize),
        };
        // Wire 2: the tell is D's fourth field, exactly one byte.
        let tell = c["tell"].as_u64().unwrap_or_else(|| panic!("{name}: missing tell"));
        assert!(tell <= 6, "{name}: tell {tell} is none of the seven");
        tells.insert(tell);
        let mut d = vec![kind as u8];
        d.extend(canonical(&[
            F::S(&s(c, "sender_user_id")),
            F::S(&s(c, "sender_device_id")),
            F::B(&body),
            F::B(&[tell as u8]),
        ]));
        let k = (1..=max_classes)
            .find(|k| 4 + d.len() <= k * class - header - 16)
            .unwrap_or_else(|| panic!("{name}: past K_MAX"));
        assert_eq!(k as u64, c["expect"]["k"].as_u64().unwrap(), "{name}: k");
        let mut plaintext = vec![0u8; k * class - header - 16];
        plaintext[..4].copy_from_slice(&(d.len() as u32).to_be_bytes());
        plaintext[4..4 + d.len()].copy_from_slice(&d);

        // Sealed again, here: the same bytes the TS sealer wrote.
        let nonce = h(&s(c, "nonce"));
        let sealed = core::secretbox_seal(key.clone(), nonce.clone(), plaintext.clone()).unwrap();
        let mut deposit = vec![wire_version as u8, suite as u8];
        deposit.extend_from_slice(key_id);
        deposit.extend_from_slice(&eph_pub);
        deposit.extend_from_slice(&enc.ciphertext);
        deposit.extend_from_slice(&nonce);
        deposit.extend_from_slice(&sealed);
        assert_eq!(deposit.len(), k * class, "{name}: whole classes");
        assert_eq!(hex(&Sha256::digest(&deposit)), s(&c["expect"], "deposit_sha256"), "{name}: deposit");

        // And the vector's own box opens under the key derived here.
        if let Some(b64) = c["expect"].get("deposit").and_then(|d| d.as_str()) {
            let theirs = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
            assert_eq!(theirs, deposit, "{name}: deposit bytes");
            let opened = core::secretbox_open(key, theirs[1126..1150].to_vec(), theirs[1150..].to_vec()).unwrap();
            assert_eq!(opened, plaintext, "{name}: opened");
        }
    }
    assert_eq!(
        tells.into_iter().collect::<Vec<_>>(),
        vec![0, 1, 2, 3, 4, 5, 6],
        "a seal case for each tell: nothing, message, request, accept, pin, mention, invitation"
    );
}

#[test]
fn sender_cert_signatures_verify_strictly() {
    let v = load("sender-cert.json");
    let certs = v["certificates"].as_array().unwrap();
    assert!(!certs.is_empty());
    for c in certs {
        let name = s(c, "name");
        let body = h(&s(c, "cert_body"));
        let sig = h(&s(c, "signature"));
        let public = h(&s(c, "device_ed25519_pub"));
        let ext1 = h(&s(c, "ext1"));
        // ext1 = canonical(cert_body, sig): the framing agrees too.
        assert_eq!(ext1, canonical(&[F::B(&body), F::B(&sig)]), "{name}: ext1");
        assert_eq!(
            core::ed25519_verify_strict(sig.clone(), body.clone(), public.clone()),
            c["valid"].as_bool().unwrap(),
            "{name}"
        );
    }
}
