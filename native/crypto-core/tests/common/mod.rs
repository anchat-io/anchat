//! Shared by the PQXDH and ratchet vector readers: hex, the vector
//! files, and the crate's own primitives under the names the protocol uses.
//! Nothing here is a protocol step; each reader composes them from the protocol.
#![allow(dead_code)]

use anchat_crypto_core as core;

pub mod ratchet_header;

pub fn h(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A file under `tests/vectors/`, the contract TS writes and this crate reads.
pub fn vectors(name: &str) -> serde_json::Value {
    let path = format!("{}/../../tests/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap()
}

/// A hex string field, decoded.
pub fn hx(v: &serde_json::Value, k: &str) -> Vec<u8> {
    h(v[k].as_str().unwrap_or_else(|| panic!("missing hex field {k}")))
}

pub fn st(v: &serde_json::Value, k: &str) -> String {
    v[k].as_str().unwrap_or_else(|| panic!("missing string field {k}")).to_string()
}

/// The `draws` of a case or step, in order: (kind, bytes).
pub fn draws(v: &serde_json::Value) -> Vec<(String, Vec<u8>)> {
    v["draws"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| (st(d, "kind"), hx(d, "hex")))
        .collect()
}

pub fn cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

/// `LP(x) = uint16_len(x) ∥ x`.
pub fn lp(x: &[u8]) -> Vec<u8> {
    let n = u16::try_from(x.len()).expect("field fits the uint16 prefix");
    cat(&[&n.to_be_bytes(), x])
}

/// HKDF-SHA256; an empty salt is the RFC's "no salt" (32 zeros).
pub fn hkdf(ikm: &[u8], salt: &[u8], info: &[u8], len: u32) -> Vec<u8> {
    core::hkdf_sha256(ikm.to_vec(), salt.to_vec(), info.to_vec(), len).unwrap()
}

pub fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    core::hmac_sha256(key.to_vec(), data.to_vec())
}

pub fn sha256(data: &[u8]) -> Vec<u8> {
    core::sha256(data.to_vec())
}

pub fn x25519_pub(secret: &[u8]) -> Vec<u8> {
    core::x25519_public_key(secret.to_vec()).unwrap()
}

/// X25519 with the protocol's refusal: an all-zero result is never used.
pub fn agree(name: &str, secret: &[u8], public: &[u8]) -> Vec<u8> {
    let shared = core::x25519_shared_secret(secret.to_vec(), public.to_vec()).unwrap();
    assert!(shared.iter().any(|b| *b != 0), "{name}: all-zero X25519 result must be refused");
    shared
}

pub fn mlkem_pub(seed: &[u8]) -> Vec<u8> {
    core::mlkem768_public_key_from_seed(seed.to_vec()).unwrap()
}

/// ML-KEM-768 encapsulation with the recorded `m`: (ciphertext, shared secret).
pub fn encaps(public: &[u8], m: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let e = core::mlkem768_encapsulate_derand(public.to_vec(), m.to_vec()).unwrap();
    (e.ciphertext, e.shared_secret)
}

pub fn decaps(ciphertext: &[u8], seed: &[u8]) -> Vec<u8> {
    core::mlkem768_decapsulate_with_seed(ciphertext.to_vec(), seed.to_vec()).unwrap()
}

pub fn seal(key: &[u8], nonce: &[u8], plaintext: &[u8]) -> Vec<u8> {
    core::secretbox_seal(key.to_vec(), nonce.to_vec(), plaintext.to_vec()).unwrap()
}

pub fn open(key: &[u8], nonce: &[u8], boxed: &[u8]) -> Option<Vec<u8>> {
    core::secretbox_open(key.to_vec(), nonce.to_vec(), boxed.to_vec()).ok()
}

/// `nonce24 ∥ secretbox(key, nonce, plaintext)`: the sealed header and
/// the sealed key confirmation are both this shape.
pub fn seal_with_nonce(key: &[u8], nonce: &[u8], plaintext: &[u8]) -> Vec<u8> {
    cat(&[nonce, &seal(key, nonce, plaintext)])
}

pub fn open_with_nonce(key: &[u8], sealed: &[u8]) -> Option<Vec<u8>> {
    if sealed.len() <= 24 {
        return None;
    }
    open(key, &sealed[..24], &sealed[24..])
}
