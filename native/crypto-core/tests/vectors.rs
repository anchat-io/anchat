//! The vectors are the contract: `tests/vectors/crypto-core.json`
//! and the Ed25519 strict set in `tests/vectors/roster-chain.json`, run against
//! the crate directly. Jest runs the same two files against the same crate
//! through its Node binding (`tests/specs/crypto-core-vectors.test.ts`). The App
//! Lock PIN's hardware binding has its own file, `tests/vectors/crypto-core-pin.json`
//! (Jest: `tests/specs/pin-hardware-binding.test.ts`).

use anchat_crypto_core as core;
use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};

fn h(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn vectors() -> serde_json::Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/vectors/crypto-core.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn s(v: &serde_json::Value, k: &str) -> String {
    v[k].as_str().unwrap_or_else(|| panic!("missing {k}")).to_string()
}

fn gate() {
    core::rng_health_check().expect("the platform CSPRNG passes its own health check");
}

#[test]
fn x25519() {
    for v in vectors()["x25519"].as_array().unwrap() {
        let name = s(v, "name");
        let shared = core::x25519_shared_secret(h(&s(v, "secret")), h(&s(v, "public"))).unwrap();
        assert_eq!(hex(&shared), s(v, "shared"), "{name}");
        let public = core::x25519_public_key(h(&s(v, "secret"))).unwrap();
        assert_eq!(hex(&public), s(v, "derived_public"), "{name} (public key)");
    }
    assert!(core::x25519_public_key(vec![0; 31]).is_err());
    assert!(core::x25519_shared_secret(vec![0; 32], vec![0; 33]).is_err());
}

#[test]
fn x25519_generate_is_behind_the_gate_and_agrees() {
    gate();
    let a = core::x25519_generate().unwrap();
    let b = core::x25519_generate().unwrap();
    assert_ne!(a.secret_key, b.secret_key);
    assert_eq!(a.public_key, core::x25519_public_key(a.secret_key.clone()).unwrap());
    assert_eq!(
        core::x25519_shared_secret(a.secret_key.clone(), b.public_key.clone()).unwrap(),
        core::x25519_shared_secret(b.secret_key.clone(), a.public_key.clone()).unwrap()
    );
}

#[test]
fn ed25519() {
    for v in vectors()["ed25519"].as_array().unwrap() {
        let name = s(v, "name");
        assert_eq!(hex(&core::ed25519_public_key(h(&s(v, "seed"))).unwrap()), s(v, "public"), "{name}");
        let sig = core::ed25519_sign(h(&s(v, "seed")), h(&s(v, "message"))).unwrap();
        assert_eq!(hex(&sig), s(v, "signature"), "{name}");
        assert!(core::ed25519_verify_strict(sig, h(&s(v, "message")), h(&s(v, "public"))), "{name}");
    }
}

#[derive(Deserialize)]
struct RosterVectors {
    ed25519: Vec<StrictCase>,
}
#[derive(Deserialize)]
struct StrictCase {
    name: String,
    public_key: String,
    message: String,
    signature: String,
    valid: bool,
}

#[test]
fn ed25519_strict_matches_the_roster_chain_set() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/vectors/roster-chain.json");
    let vectors: RosterVectors = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert!(!vectors.ed25519.is_empty());
    let b64 = base64::engine::general_purpose::STANDARD;
    for c in vectors.ed25519 {
        let got = core::ed25519_verify_strict(
            b64.decode(&c.signature).unwrap(),
            b64.decode(&c.message).unwrap(),
            b64.decode(&c.public_key).unwrap(),
        );
        assert_eq!(got, c.valid, "{}", c.name);
    }
    // Malformed input is a refusal, never a panic.
    assert!(!core::ed25519_verify_strict(vec![0; 63], vec![], vec![0; 32]));
    assert!(!core::ed25519_verify_strict(vec![0; 64], vec![], vec![0; 31]));
    assert!(!core::ed25519_verify_strict(vec![0xff; 64], vec![], vec![0xff; 32]));
}

#[test]
fn mlkem768_acvp_and_noble() {
    let v = vectors();
    let m = &v["mlkem768"];
    for t in m["acvp_keygen"].as_array().unwrap() {
        let kp = core::mlkem768_keygen(h(&s(t, "seed"))).unwrap();
        assert_eq!(hex(&kp.public_key), s(t, "ek"), "{}", s(t, "name"));
        assert_eq!(hex(&kp.secret_key), s(t, "dk"), "{}", s(t, "name"));
        assert_eq!(
            hex(&core::mlkem768_public_key_from_seed(h(&s(t, "seed"))).unwrap()),
            s(t, "ek")
        );
    }
    for t in m["acvp_encapsulation"].as_array().unwrap() {
        let e = core::mlkem768_encapsulate_derand(h(&s(t, "ek")), h(&s(t, "m"))).unwrap();
        assert_eq!(hex(&e.ciphertext), s(t, "c"), "{}", s(t, "name"));
        assert_eq!(hex(&e.shared_secret), s(t, "k"), "{}", s(t, "name"));
    }
    for t in m["acvp_decapsulation"].as_array().unwrap() {
        let k = core::mlkem768_decapsulate(h(&s(t, "c")), h(&s(t, "dk"))).unwrap();
        assert_eq!(hex(&k), s(t, "k"), "{}", s(t, "name"));
    }
    for t in m["noble_keygen"].as_array().unwrap() {
        let name = s(t, "name");
        let kp = core::mlkem768_keygen(h(&s(t, "seed"))).unwrap();
        assert_eq!(hex(&Sha256::digest(&kp.public_key)), s(t, "public_key_sha256"), "{name}");
        assert_eq!(hex(&Sha256::digest(&kp.secret_key)), s(t, "secret_key_sha256"), "{name}");
        assert_eq!(hex(&kp.public_key[..32]), s(t, "public_key_prefix"), "{name}");
        let e = core::mlkem768_encapsulate_derand(kp.public_key.clone(), h(&s(t, "m"))).unwrap();
        assert_eq!(hex(&Sha256::digest(&e.ciphertext)), s(t, "ciphertext_sha256"), "{name}");
        assert_eq!(hex(&e.shared_secret), s(t, "shared_secret"), "{name}");
        // The seed form decapsulates to the same secret as the expanded key.
        assert_eq!(
            core::mlkem768_decapsulate_with_seed(e.ciphertext, h(&s(t, "seed"))).unwrap(),
            e.shared_secret
        );
    }
}

#[test]
fn mlkem768_refuses_malformed_input() {
    gate();
    assert!(core::mlkem768_keygen(vec![0; 63]).is_err());
    assert!(core::mlkem768_encapsulate(vec![0; 1183]).is_err());
    // A public key with a coefficient >= q fails the FIPS 203 modulus check.
    let mut pk = core::mlkem768_keygen(vec![7; 64]).unwrap().public_key;
    pk[0] = 0xff;
    pk[1] = 0xff;
    assert!(matches!(
        core::mlkem768_encapsulate(pk),
        Err(core::CoreError::InvalidInput { .. })
    ));
    assert!(core::mlkem768_decapsulate(vec![0; 1087], vec![0; 2400]).is_err());
    assert!(core::mlkem768_decapsulate(vec![0; 1088], vec![0; 2399]).is_err());
}

#[test]
fn mlkem768_roundtrip_with_fresh_randomness() {
    gate();
    let kp = core::mlkem768_keygen(core::random_bytes(64).unwrap()).unwrap();
    let e = core::mlkem768_encapsulate(kp.public_key.clone()).unwrap();
    assert_eq!(core::mlkem768_decapsulate(e.ciphertext.clone(), kp.secret_key).unwrap(), e.shared_secret);
}

#[test]
fn secretbox() {
    for v in vectors()["secretbox"].as_array().unwrap() {
        let name = s(v, "name");
        let boxed = core::secretbox_seal(h(&s(v, "key")), h(&s(v, "nonce")), h(&s(v, "message"))).unwrap();
        assert_eq!(hex(&boxed), s(v, "box"), "{name}");
        let opened = core::secretbox_open(h(&s(v, "key")), h(&s(v, "nonce")), boxed.clone()).unwrap();
        assert_eq!(hex(&opened), s(v, "message"), "{name}");
        let mut bad = boxed;
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(matches!(
            core::secretbox_open(h(&s(v, "key")), h(&s(v, "nonce")), bad),
            Err(core::CoreError::AuthenticationFailed)
        ));
    }
    assert!(matches!(
        core::secretbox_open(vec![0; 32], vec![0; 24], vec![0; 15]),
        Err(core::CoreError::InvalidLength { .. })
    ));
}

#[test]
fn local_blob_is_secretstores_format_byte_for_byte() {
    for v in vectors()["local_blob"].as_array().unwrap() {
        let name = s(v, "name");
        let suite = v["suite"].as_u64().unwrap() as u8;
        let sealed = core::local_blob_seal_derand(h(&s(v, "wrap_key")), suite, h(&s(v, "nonce")), h(&s(v, "data"))).unwrap();
        assert_eq!(hex(&sealed), s(v, "blob"), "{name}");
        let opened = core::local_blob_open(h(&s(v, "wrap_key")), sealed.clone()).unwrap();
        assert_eq!(opened.suite, suite, "{name}");
        assert_eq!(hex(&opened.data), s(v, "data"), "{name}");
    }
}

#[test]
fn local_blob_names_each_way_it_can_be_wrong() {
    gate();
    let key = core::random_bytes(32).unwrap();
    let blob = core::local_blob_seal(key.clone(), 1, b"secret".to_vec()).unwrap();
    assert_eq!(blob[0], 1, "the suite is the first byte");
    // A fresh nonce per seal.
    assert_ne!(blob, core::local_blob_seal(key.clone(), 1, b"secret".to_vec()).unwrap());

    // Zero is not a suite: refused on the way in and on the way out.
    assert!(matches!(core::local_blob_seal(key.clone(), 0, vec![1]), Err(core::CoreError::MissingSuite)));
    let mut zero = blob.clone();
    zero[0] = 0;
    assert!(matches!(core::local_blob_open(key.clone(), zero), Err(core::CoreError::MissingSuite)));

    // The outer byte edited: the box still opens, and the two copies disagree.
    let mut swapped = blob.clone();
    swapped[0] = 2;
    assert!(matches!(
        core::local_blob_open(key.clone(), swapped),
        Err(core::CoreError::SuiteMismatch { declared: 2, bound: 1 })
    ));

    // Wrong key, altered box, too short: three different facts.
    assert!(matches!(
        core::local_blob_open(core::random_bytes(32).unwrap(), blob.clone()),
        Err(core::CoreError::AuthenticationFailed)
    ));
    let mut altered = blob.clone();
    let last = altered.len() - 1;
    altered[last] ^= 1;
    assert!(matches!(core::local_blob_open(key.clone(), altered), Err(core::CoreError::AuthenticationFailed)));
    assert!(matches!(core::local_blob_open(key.clone(), blob[..20].to_vec()), Err(core::CoreError::InvalidLength { .. })));
    assert!(matches!(core::local_blob_open(vec![0; 31], blob), Err(core::CoreError::InvalidLength { .. })));
}

/// The AEAD overhead is a wire fact (`wireSizes.json`), written once. The core
/// reads its tag size from the crate, so the pin is that the two agree.
#[test]
fn the_cores_aead_overhead_is_the_wire_fact() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/data/crypto/v2/wireSizes.json");
    let facts: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let fact = facts["aeadOverheadBytes"].as_u64().unwrap() as usize;
    assert_eq!(core::SECRETBOX_TAG_BYTES, fact);
    // And it is what a blob adds: suite, nonce, tag, and the suite inside the box.
    let blob = core::local_blob_seal_derand(vec![1; 32], 1, vec![2; core::SECRETBOX_NONCE_BYTES], vec![0; 10]).unwrap();
    assert_eq!(blob.len(), 10 + 1 + core::SECRETBOX_NONCE_BYTES + fact + 1);
}

#[test]
fn hashes_and_macs() {
    let v = vectors();
    for t in v["sha"].as_array().unwrap() {
        assert_eq!(hex(&core::sha256(h(&s(t, "message")))), s(t, "sha256"), "{}", s(t, "name"));
        assert_eq!(hex(&core::sha512(h(&s(t, "message")))), s(t, "sha512"), "{}", s(t, "name"));
    }
    for t in v["hmac"].as_array().unwrap() {
        assert_eq!(hex(&core::hmac_sha256(h(&s(t, "key")), h(&s(t, "data")))), s(t, "sha256"), "{}", s(t, "name"));
        assert_eq!(hex(&core::hmac_sha512(h(&s(t, "key")), h(&s(t, "data")))), s(t, "sha512"), "{}", s(t, "name"));
    }
}

#[test]
fn hkdf() {
    let v = vectors();
    for t in v["hkdf"].as_array().unwrap() {
        let okm = core::hkdf_sha256(
            h(&s(t, "ikm")),
            h(&s(t, "salt")),
            h(&s(t, "info")),
            t["length"].as_u64().unwrap() as u32,
        )
        .unwrap();
        assert_eq!(hex(&okm), s(t, "okm"), "{}", s(t, "name"));
    }
    assert!(core::hkdf_sha256(vec![1], vec![], vec![], 255 * 32 + 1).is_err());
}

fn block_on<T>(f: impl std::future::Future<Output = T>) -> T {
    // The crate's futures wake from a worker thread; a parking executor is enough.
    use std::pin::pin;
    use std::sync::Arc;
    use std::task::{Context, Poll, Wake, Waker};
    use std::thread::{self, Thread};
    struct Unpark(Thread);
    impl Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = Waker::from(Arc::new(Unpark(thread::current())));
    let mut cx = Context::from_waker(&waker);
    let mut f = pin!(f);
    loop {
        match f.as_mut().poll(&mut cx) {
            Poll::Ready(v) => return v,
            Poll::Pending => thread::park(),
        }
    }
}

#[test]
fn argon2id() {
    for t in vectors()["argon2id"].as_array().unwrap() {
        let tag = block_on(core::argon2id(
            h(&s(t, "password")),
            h(&s(t, "salt")),
            t["memory_kib"].as_u64().unwrap() as u32,
            t["passes"].as_u64().unwrap() as u32,
            t["lanes"].as_u64().unwrap() as u32,
            t["version"].as_u64().unwrap() as u32,
            t["length"].as_u64().unwrap() as u32,
        ))
        .unwrap();
        assert_eq!(hex(&tag), s(t, "tag"), "{}", s(t, "name"));
    }
}

#[test]
fn argon2id_refuses_parameters_past_the_ceiling() {
    for (m, t, p) in [(1_048_577, 3, 1), (65_536, 11, 1), (65_536, 3, 5), (4, 3, 1)] {
        let r = block_on(core::argon2id(vec![1], vec![0; 16], m, t, p, 0x13, 32));
        assert!(matches!(r, Err(core::CoreError::KdfParams { .. })), "m={m} t={t} p={p}");
    }
    assert!(matches!(
        block_on(core::argon2id(vec![1], vec![0; 16], 64, 1, 1, 0x99, 32)),
        Err(core::CoreError::KdfParams { .. })
    ));
}

#[test]
fn prekey_batch_seals_and_discloses_only_public_halves() {
    gate();
    let wrap_key = core::random_bytes(32).unwrap();
    let ids: Vec<String> = (0..5).map(|i| format!("opk-{i}")).collect();
    let batch = block_on(core::generate_sealed_prekeys(wrap_key.clone(), ids.clone(), 1)).unwrap();
    assert_eq!(batch.len(), 5);
    let mut publics = std::collections::HashSet::new();
    for (p, id) in batch.iter().zip(&ids) {
        assert_eq!(&p.key_id, id);
        assert_eq!(p.x25519_public.len(), 32);
        assert_eq!(p.mlkem_public.len(), 1184);
        assert_eq!(p.sealed_secret.len(), 1 + core::SECRETBOX_NONCE_BYTES + core::SECRETBOX_TAG_BYTES + 1 + 96);
        assert!(publics.insert(p.x25519_public.clone()), "every prekey is its own");
        // What was sealed is exactly the pair the public halves belong to.
        let opened = core::local_blob_open(wrap_key.clone(), p.sealed_secret.clone()).unwrap();
        assert_eq!(opened.suite, 1);
        assert_eq!(opened.data.len(), 96);
        assert_eq!(core::x25519_public_key(opened.data[..32].to_vec()).unwrap(), p.x25519_public);
        assert_eq!(core::mlkem768_public_key_from_seed(opened.data[32..].to_vec()).unwrap(), p.mlkem_public);
    }
    // Refusals.
    let dup = block_on(core::generate_sealed_prekeys(wrap_key.clone(), vec!["a".into(), "a".into()], 1));
    assert!(matches!(dup, Err(core::CoreError::InvalidInput { .. })));
    // Zero is no suite.
    assert!(matches!(
        block_on(core::generate_sealed_prekeys(wrap_key.clone(), vec!["a".into()], 0)),
        Err(core::CoreError::MissingSuite)
    ));
    assert!(block_on(core::generate_sealed_prekeys(vec![0; 31], vec!["a".into()], 1)).is_err());
}

#[test]
fn core_info_names_its_version() {
    assert_eq!(core::core_info().version, env!("CARGO_PKG_VERSION"));
}

/// A signed prekey the core made (`tests/specs/crypto-core-signed-prekey.test.ts`
/// writes the file): its signature verifies, strictly, over the `prekey-v5` bytes
/// the app builds (the suite and the session suites the device accepts inside
/// them), and its sealed secret opens as a local blob of the
/// same suite holding the halves the published keys belong to.
#[test]
fn a_signed_prekey_the_core_made_verifies_and_opens() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/vectors/crypto-core-signed-prekey.json");
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let b64 = base64::engine::general_purpose::STANDARD;
    let sp = &v["publish"]["signed_prekey"];
    let sig = b64.decode(s(sp, "device_sig")).unwrap();
    assert!(
        core::ed25519_verify_strict(sig.clone(), h(&s(&v, "signed_bytes")), h(&s(&v, "device_public_key"))),
        "the device signature over the app's canonical bytes"
    );
    // The bytes are the v5 label's, the advertisement right after the suite: the
    // published set, as its decimal string.
    let signed = h(&s(&v, "signed_bytes"));
    let label = b"anchat-prekey-v5";
    assert_eq!(&signed[4..4 + label.len()], label, "the v5 label");
    let set = sp["session_suites"].as_u64().unwrap().to_string();
    let at = 4 + label.len() + 4 + 1; // the suite frame: length, one digit
    assert_eq!(&signed[at..at + 4], &(set.len() as u32).to_be_bytes(), "the set's frame");
    assert_eq!(&signed[at + 4..at + 4 + set.len()], set.as_bytes(), "the set signed is the set published");
    // The suite is inside the signed bytes: another message does not verify.
    let mut other = h(&s(&v, "signed_bytes"));
    let last = other.len() - 1;
    other[last] ^= 1;
    assert!(!core::ed25519_verify_strict(sig, other, h(&s(&v, "device_public_key"))));

    let opened = core::local_blob_open(h(&s(&v, "wrap_key")), b64.decode(s(&v, "sealed_secret")).unwrap()).unwrap();
    assert_eq!(opened.suite as u64, v["suite"].as_u64().unwrap());
    assert_eq!(opened.data.len(), 96);
    assert_eq!(
        core::x25519_public_key(opened.data[..32].to_vec()).unwrap(),
        b64.decode(s(sp, "x25519_spk_pub")).unwrap()
    );
    assert_eq!(
        core::mlkem768_public_key_from_seed(opened.data[32..].to_vec()).unwrap(),
        b64.decode(s(sp, "mlkem_spk_pub")).unwrap()
    );
}

#[test]
fn p256_verification() {
    for t in vectors()["p256"].as_array().unwrap() {
        let name = s(t, "name");
        let valid = t["valid"].as_bool().unwrap();
        assert_eq!(
            core::p256_verify_raw(h(&s(t, "signature_raw")), h(&s(t, "hash")), h(&s(t, "public_key"))),
            valid,
            "{name} (raw)"
        );
        assert_eq!(
            core::p256_verify_der(h(&s(t, "signature_der")), h(&s(t, "hash")), h(&s(t, "public_key"))),
            valid,
            "{name} (der)"
        );
        if let Ok(raw) = core::p256_signature_der_to_raw(h(&s(t, "signature_der"))) {
            assert_eq!(hex(&raw), s(t, "signature_raw"), "{name} (der to raw)");
        }
    }
    // Malformed input is a refusal, never a panic.
    assert!(!core::p256_verify_raw(vec![1; 63], vec![0; 32], vec![4; 65]));
    assert!(!core::p256_verify_der(vec![0x30, 0x00], vec![0; 32], vec![]));
    assert!(core::p256_signature_der_to_raw(vec![1, 2, 3]).is_err());
}

fn pin_vectors() -> serde_json::Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/vectors/crypto-core-pin.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// The App Lock PIN's scalar for the Secure Enclave (`pin.rs`): RFC 9380
/// hash_to_field over the P-256 order, as @noble/curves computes it, and its
/// point; zero is refused by name.
#[test]
fn pin_scalar_and_point() {
    let v = pin_vectors();
    assert_eq!(s(&v, "dst").as_bytes(), core::PIN_SCALAR_DST);
    for t in v["scalar"].as_array().unwrap() {
        let name = s(t, "name");
        let scalar = core::pin_scalar(h(&s(t, "pin_key"))).unwrap();
        assert_eq!(hex(&scalar), s(t, "scalar"), "{name} (scalar)");
        assert_eq!(hex(&core::p256_public_point(scalar).unwrap()), s(t, "point"), "{name} (point)");
    }
    let zero = core::p256_public_point(vec![0; 32]).unwrap_err();
    assert!(matches!(zero, core::CoreError::InvalidInput { ref reason } if reason.contains("zero")));
    assert!(core::pin_scalar(vec![0; 31]).is_err());
}

/// The whole PIN check up to the hardware: Argon2id (64 MiB, 3 passes, 1 lane),
/// the scalar and the point the enclave is handed, and the iOS tag's HKDF over
/// the enclave's answer.
#[test]
fn pin_chain_up_to_the_hardware() {
    for t in pin_vectors()["chain"].as_array().unwrap() {
        let name = s(t, "name");
        let n = |k: &str| t[k].as_u64().unwrap() as u32;
        let k = block_on(core::argon2id(
            s(t, "pin").into_bytes(),
            h(&s(t, "salt")),
            n("m"),
            n("t"),
            n("p"),
            0x13,
            32,
        ))
        .unwrap();
        assert_eq!(hex(&k), s(t, "pin_key"), "{name} (argon2id)");
        let scalar = core::pin_scalar(k).unwrap();
        assert_eq!(hex(&scalar), s(t, "scalar"), "{name} (scalar)");
        assert_eq!(hex(&core::p256_public_point(scalar).unwrap()), s(t, "point"), "{name} (point)");
        let tag = core::hkdf_sha256(h(&s(t, "ecdh_shared")), vec![], h(&s(t, "tag_info")), 32).unwrap();
        assert_eq!(hex(&tag), s(t, "ios_tag"), "{name} (iOS tag)");
        let android = core::hmac_sha256(h(&s(t, "keystore_hmac_key")), h(&s(t, "pin_key")));
        assert_eq!(hex(&android), s(t, "android_tag"), "{name} (Android tag)");
    }
}

fn scrypt_case(t: &serde_json::Value) {
    let dk = block_on(core::scrypt(
        h(&s(t, "password")),
        h(&s(t, "salt")),
        t["n"].as_u64().unwrap(),
        t["r"].as_u64().unwrap() as u32,
        t["p"].as_u64().unwrap() as u32,
        t["length"].as_u64().unwrap() as u32,
    ))
    .unwrap();
    assert_eq!(hex(&dk), s(t, "dk"), "{}", s(t, "name"));
}

#[test]
fn scrypt_rfc7914_and_the_wallet_sdks_parameters() {
    let v = vectors();
    for t in v["scrypt"].as_array().unwrap() {
        if !t["slow"].as_bool().unwrap() {
            scrypt_case(t);
        }
    }
}

/// RFC 7914 §12 vector 4: N = 2^20, r = 8, exactly the 1 GiB bound. Run it with
/// `cargo test --release -- --ignored`.
#[test]
#[ignore]
fn scrypt_rfc7914_the_one_gigabyte_vector() {
    let v = vectors();
    for t in v["scrypt"].as_array().unwrap() {
        if t["slow"].as_bool().unwrap() {
            scrypt_case(t);
        }
    }
}

/// PBKDF2-HMAC-SHA512: the published answers for RFC 6070's inputs,
/// two blocks, a key past the SHA-512 block, and the BIP-39 reference seeds.
#[test]
fn pbkdf2_hmac_sha512_published_answers_and_the_bip39_seeds() {
    let v = vectors();
    let cases = v["pbkdf2_sha512"].as_array().unwrap();
    assert!(cases.len() >= 8, "the vector file lost its PBKDF2 cases");
    for t in cases {
        let dk = block_on(core::pbkdf2_hmac_sha512(
            h(&s(t, "password")),
            h(&s(t, "salt")),
            t["iterations"].as_u64().unwrap() as u32,
            t["length"].as_u64().unwrap() as u32,
        ))
        .unwrap();
        assert_eq!(hex(&dk), s(t, "dk"), "{}", s(t, "name"));
    }
}

#[test]
fn pbkdf2_refuses_parameters_outside_its_bound_by_name() {
    let go = |c: u32, len: u32| block_on(core::pbkdf2_hmac_sha512(vec![1], vec![2], c, len));
    assert!(go(2048, 64).is_ok());
    for (c, len, why) in [
        (0u32, 64u32, "no iterations"),
        (1_000_001, 64, "iterations past the bound"),
        (1, 0, "empty output"),
        (1, 1025, "output past 1024"),
    ] {
        match go(c, len) {
            Err(core::CoreError::KdfParams { reason }) => {
                assert!(reason.contains("outside the bound"), "{why}: {reason}");
                assert!(reason.contains("1000000") && reason.contains("1024"), "{why}: {reason}");
            }
            other => panic!("{why}: expected KdfParams, got {other:?}"),
        }
    }
}

#[test]
fn scrypt_refuses_parameters_outside_its_bound_by_name() {
    let go = |n: u64, r: u32, p: u32, len: u32| block_on(core::scrypt(vec![1], vec![2; 16], n, r, p, len));
    // Inside: the SDK's own, and the floor of its vault check.
    assert!(go(4096, 8, 1, 32).is_ok());
    for (n, r, p, len, why) in [
        (1u64 << 21, 1, 1, 32, "N past 2^20"),
        (1000, 8, 1, 32, "N not a power of two"),
        (1, 8, 1, 32, "N below 2"),
        (0, 8, 1, 32, "N zero"),
        (16, 0, 1, 32, "r zero"),
        (16, 33, 1, 32, "r past 32"),
        (16, 8, 0, 32, "p zero"),
        (16, 8, 17, 32, "p past 16"),
        (1 << 20, 9, 1, 32, "memory past 1 GiB"),
        (16, 8, 1, 0, "empty output"),
        (16, 8, 1, 1025, "output past 1024"),
    ] {
        match go(n, r, p, len) {
            Err(core::CoreError::KdfParams { reason }) => {
                assert!(reason.contains("outside the bound") || reason.contains("past the bound"), "{why}: {reason}");
                // The bound is SAID, not only enforced.
                assert!(reason.contains("2^20") && reason.contains("1073741824"), "{why}: {reason}");
            }
            other => panic!("{why}: expected KdfParams, got {other:?}"),
        }
    }
}
