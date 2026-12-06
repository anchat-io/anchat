//! Padmé against its vectors: `tests/vectors/padme.json`,
//! written by `serverless/oramahost/padme_test.go`; the same file is read by Go
//! and by Jest (`tests/specs/padme.test.ts`). The seal pads with this function,
//! the reservation check with Go's, the quota display with TS's: one answer.

use anchat_crypto_core as core;
use serde_json::Value;

fn vectors() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/vectors/padme.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn u(v: &Value, k: &str) -> u64 {
    v[k].as_u64().unwrap_or_else(|| panic!("missing {k}"))
}

#[test]
fn every_pair_is_padded_as_the_vectors_state() {
    let v = vectors();
    let pairs = v["pairs"].as_array().unwrap();
    assert!(pairs.len() > 200);
    for p in pairs {
        let x = u(p, "x");
        assert_eq!(core::padme(x), u(p, "padme"), "padme({x})");
        assert_eq!(
            core::padme(u(p, "padme")),
            u(p, "padme"),
            "idempotent at {x}"
        );
    }
}

#[test]
fn each_bands_worst_case_and_its_sealed_size() {
    let v = vectors();
    for band in v["overhead"].as_array().unwrap() {
        let (x, p) = (u(band, "worst_x"), u(band, "worst_padme"));
        assert_eq!(core::padme(x), p, "band E = {}", u(band, "e"));
        // A file whose padded stream is P (P = padme(L + 8), so L = P − 8).
        if p >= 8 {
            assert_eq!(
                core::sealed_file_size(p - 8),
                u(band, "sealed_bytes_at_worst"),
                "band E = {}",
                u(band, "e")
            );
        }
    }
}
