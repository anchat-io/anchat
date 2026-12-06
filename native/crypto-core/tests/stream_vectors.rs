//! The encrypted-file format against its vectors (version 2): `tests/vectors/crypto-core-stream.json`, written from @noble/ciphers
//! and node:crypto by `tests/scripts/crypto-core-stream-vectors.mjs`. Jest runs the
//! same file through the Node addon (`tests/specs/crypto-core-stream.test.ts`).

use std::future::Future;
use std::path::PathBuf;
use std::pin::pin;
use std::sync::Arc;
use std::task::{Context, Poll, Wake};

use anchat_crypto_core as core;
use core::FileCryptoError as E;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn h(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn det(label: &str, n: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(n + 32);
    let mut block = Sha256::digest(label.as_bytes()).to_vec();
    while out.len() < n {
        out.extend_from_slice(&block);
        block = Sha256::digest(&block).to_vec();
    }
    out.truncate(n);
    out
}

fn vectors() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/vectors/crypto-core-stream.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// The async exports, driven to completion on this thread.
fn block_on<F: Future>(f: F) -> F::Output {
    struct Unpark(std::thread::Thread);
    impl Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = Arc::new(Unpark(std::thread::current())).into();
    let mut cx = Context::from_waker(&waker);
    let mut f = pin!(f);
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
        std::thread::park();
    }
}

/// A directory of this test's own: the tests of a binary run side by side.
fn dir(test: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("anchat-stream-{}-{test}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn path_str(p: &std::path::Path) -> String {
    p.to_str().unwrap().to_string()
}

/// The error's name and fields, as the vectors write them.
fn named(e: &E) -> (&'static str, Value) {
    match e {
        E::LegacyEnvelope => ("LegacyEnvelope", json!({})),
        E::NotASealedFile => ("NotASealedFile", json!({})),
        E::FileVersionRetired => ("FileVersionRetired", json!({})),
        E::Malformed { sealed_bytes } => ("Malformed", json!({ "sealed_bytes": sealed_bytes })),
        E::PaddingNotCanonical => ("PaddingNotCanonical", json!({})),
        E::HeaderTruncated => ("HeaderTruncated", json!({})),
        E::UnsupportedVersion { version } => ("UnsupportedVersion", json!({ "version": version })),
        E::MissingSuite => ("MissingSuite", json!({})),
        E::UnexpectedSuite { declared, expected } => (
            "UnexpectedSuite",
            json!({ "declared": declared, "expected": expected }),
        ),
        E::UnsupportedChunkSize { chunk_bytes } => (
            "UnsupportedChunkSize",
            json!({ "chunk_bytes": chunk_bytes }),
        ),
        E::HeaderAuthenticationFailed => ("HeaderAuthenticationFailed", json!({})),
        E::HeaderSwapped => ("HeaderSwapped", json!({})),
        E::Truncated { chunks } => ("Truncated", json!({ "chunks": chunks })),
        E::TrailingData { extra_bytes } => ("TrailingData", json!({ "extra_bytes": extra_bytes })),
        E::ChunkDropped { index, count } => {
            ("ChunkDropped", json!({ "index": index, "count": count }))
        }
        E::ChunkReordered { index, found } => {
            ("ChunkReordered", json!({ "index": index, "found": found }))
        }
        E::ChunkTampered { index } => ("ChunkTampered", json!({ "index": index })),
        other => panic!("not a refusal of the bytes: {other:?}"),
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_else(|| panic!("missing {k}"))
}

fn u(v: &Value, k: &str) -> usize {
    v[k].as_u64().unwrap_or_else(|| panic!("missing {k}")) as usize
}

fn case<'a>(v: &'a Value, name: &str) -> &'a Value {
    v["seal"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| s(c, "name") == name)
        .unwrap()
}

fn sealed_of(c: &Value) -> Vec<u8> {
    core::encrypt_bytes_derand(
        h(s(c, "key")),
        c["suite"].as_u64().unwrap() as u8,
        h(s(c, "nonce_prefix")),
        det(s(c, "plain_label"), u(c, "plain_bytes")),
    )
    .unwrap()
}

/// Apply a vector's edit to sealed bytes.
fn edited(v: &Value, base: &[u8], edit: &Value) -> Vec<u8> {
    let header = v["format"]["header_bytes"].as_u64().unwrap() as usize;
    let sealed_chunk = (v["format"]["chunk_bytes"].as_u64().unwrap()
        + v["format"]["tag_bytes"].as_u64().unwrap()) as usize;
    let chunk_at = |i: usize| header + i * sealed_chunk;
    let mut b = base.to_vec();
    match s(edit, "op") {
        "replace" => {
            let at = u(edit, "at");
            let with = h(s(edit, "hex"));
            b[at..at + with.len()].copy_from_slice(&with);
        }
        "cut" => b.truncate(u(edit, "keep")),
        "append" => b.extend_from_slice(&h(s(edit, "hex"))),
        "append_chunk" => {
            let i = u(edit, "index");
            let copy = base[chunk_at(i)..chunk_at(i + 1)].to_vec();
            b.extend_from_slice(&copy);
        }
        "drop_chunk" => {
            let i = u(edit, "index");
            let count = edit["count"].as_u64().unwrap_or(1) as usize;
            b.drain(chunk_at(i)..chunk_at(i + count));
        }
        "swap_chunks" => {
            let (a, c) = (u(edit, "a"), u(edit, "b"));
            let ca = base[chunk_at(a)..chunk_at(a + 1)].to_vec();
            let cb = base[chunk_at(c)..chunk_at(c + 1)].to_vec();
            b[chunk_at(a)..chunk_at(a + 1)].copy_from_slice(&cb);
            b[chunk_at(c)..chunk_at(c + 1)].copy_from_slice(&ca);
        }
        "copy_chunk" => {
            let (from, to) = (u(edit, "from"), u(edit, "to"));
            let c = base[chunk_at(from)..chunk_at(from + 1)].to_vec();
            b[chunk_at(to)..chunk_at(to + 1)].copy_from_slice(&c);
        }
        "flip" => b[u(edit, "at")] ^= 1,
        "header_of" => {
            let other = sealed_of(case(v, s(edit, "case")));
            b[..header].copy_from_slice(&other[..header]);
        }
        "object" => b = h(s(edit, "hex")),
        op => panic!("unknown edit {op}"),
    }
    b
}

fn gate() {
    core::rng_health_check().unwrap();
}

#[test]
fn the_format_is_the_one_the_vectors_state() {
    let v = vectors();
    let f = core::file_format();
    assert_eq!(
        f.header_bytes as u64,
        v["format"]["header_bytes"].as_u64().unwrap()
    );
    assert_eq!(
        f.chunk_bytes as u64,
        v["format"]["chunk_bytes"].as_u64().unwrap()
    );
    assert_eq!(
        f.tag_bytes as u64,
        v["format"]["tag_bytes"].as_u64().unwrap()
    );
}

#[test]
fn every_case_seals_to_the_vectors_bytes_in_memory_and_through_files() {
    let v = vectors();
    let d = dir("seal");
    for c in v["seal"].as_array().unwrap() {
        let name = s(c, "name");
        let plain = det(s(c, "plain_label"), u(c, "plain_bytes"));
        assert_eq!(
            hex(&Sha256::digest(&plain)),
            s(c, "plain_sha256"),
            "{name}: plaintext"
        );
        let sealed = sealed_of(c);
        assert_eq!(sealed.len(), u(c, "sealed_bytes"), "{name}");
        assert_eq!(
            core::sealed_file_size(plain.len() as u64) as usize,
            sealed.len(),
            "{name}"
        );
        assert_eq!(
            hex(&Sha256::digest(&sealed)),
            s(c, "sealed_sha256"),
            "{name}"
        );
        let header = v["format"]["header_bytes"].as_u64().unwrap() as usize;
        assert_eq!(hex(&sealed[..header]), s(c, "header"), "{name}: header");
        if let Some(full) = c["sealed_hex"].as_str() {
            assert_eq!(hex(&sealed), full, "{name}");
        }

        let plain_path = d.join(format!("{name}.plain"));
        let sealed_path = d.join(format!("{name}.sealed"));
        let opened_path = d.join(format!("{name}.opened"));
        std::fs::write(&plain_path, &plain).unwrap();
        let out = block_on(core::encrypt_file_derand(
            path_str(&plain_path),
            path_str(&sealed_path),
            h(s(c, "key")),
            1,
            h(s(c, "nonce_prefix")),
        ))
        .unwrap();
        assert_eq!(
            std::fs::read(&sealed_path).unwrap(),
            sealed,
            "{name}: the file is the bytes"
        );
        assert_eq!(hex(&out.header), s(c, "header"), "{name}");
        assert_eq!(out.plain_bytes as usize, plain.len(), "{name}");
        assert_eq!(out.sealed_bytes as usize, sealed.len(), "{name}");
        assert_eq!(hex(&out.plain_sha256), s(c, "plain_sha256"), "{name}");

        assert_eq!(
            core::decrypt_bytes(h(s(c, "key")), 1, sealed.clone()).unwrap(),
            plain,
            "{name}"
        );
        let opened = block_on(core::decrypt_file(
            path_str(&sealed_path),
            path_str(&opened_path),
            h(s(c, "key")),
            1,
        ))
        .unwrap();
        assert_eq!(std::fs::read(&opened_path).unwrap(), plain, "{name}");
        assert_eq!(hex(&opened.plain_sha256), s(c, "plain_sha256"), "{name}");
    }
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn every_refusal_is_named_in_memory_and_through_files() {
    let v = vectors();
    let d = dir("refuse");
    for (k, r) in v["refuse"].as_array().unwrap().iter().enumerate() {
        let name = s(r, "name");
        let c = case(&v, s(r, "case"));
        let base = sealed_of(c);
        let bytes = match r.get("edit") {
            Some(edit) => edited(&v, &base, edit),
            None => base,
        };
        let key = h(r["key"].as_str().unwrap_or_else(|| s(c, "key")));
        let fields = r.get("fields").cloned().unwrap_or(json!({}));

        let err = core::decrypt_bytes(key.clone(), 1, bytes.clone()).unwrap_err();
        assert_eq!(
            named(&err),
            (s(r, "error"), fields.clone()),
            "{name} (in memory)"
        );

        let sealed_path = d.join(format!("{k}.sealed"));
        let out_path = d.join(format!("{k}.opened"));
        std::fs::write(&sealed_path, &bytes).unwrap();
        let err = block_on(core::decrypt_file(
            path_str(&sealed_path),
            path_str(&out_path),
            key,
            1,
        ))
        .unwrap_err();
        assert_eq!(named(&err), (s(r, "error"), fields), "{name} (a file)");
        assert!(!out_path.exists(), "{name}: a refusal writes no output");
    }
    let leftovers = std::fs::read_dir(&d)
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".part")
        })
        .count();
    assert_eq!(leftovers, 0, "no partial plaintext is left behind");
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_reencryption_opens_under_the_new_key_only_and_refuses_a_bad_source() {
    gate();
    let v = vectors();
    let c = case(&v, "multi");
    let plain = det(s(c, "plain_label"), u(c, "plain_bytes"));
    let d = dir("reseal");
    let src = d.join("src.sealed");
    let out = d.join("out.sealed");
    std::fs::write(&src, sealed_of(c)).unwrap();
    let new_key = vec![42u8; 32];
    let sealed = block_on(core::reencrypt_file(
        path_str(&src),
        path_str(&out),
        h(s(c, "key")),
        new_key.clone(),
        1,
        None,
    ))
    .unwrap();
    assert_eq!(sealed.plain_bytes as usize, plain.len());
    assert_eq!(hex(&sealed.plain_sha256), s(c, "plain_sha256"));
    let bytes = std::fs::read(&out).unwrap();
    assert_eq!(bytes.len() as u64, sealed.sealed_bytes);
    assert_eq!(
        core::decrypt_bytes(new_key, 1, bytes.clone()).unwrap(),
        plain
    );
    assert!(matches!(
        core::decrypt_bytes(h(s(c, "key")), 1, bytes),
        Err(E::HeaderAuthenticationFailed)
    ));

    let mut bad = sealed_of(c);
    let at = bad.len() - 1;
    bad[at] ^= 1;
    std::fs::write(&src, &bad).unwrap();
    std::fs::remove_file(&out).unwrap();
    let err = block_on(core::reencrypt_file(
        path_str(&src),
        path_str(&out),
        h(s(c, "key")),
        vec![42u8; 32],
        1,
        None,
    ))
    .unwrap_err();
    assert!(matches!(err, E::ChunkTampered { index: 3 }), "{err:?}");
    assert!(!out.exists(), "a refused source writes no output");
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn fresh_seals_differ_and_open() {
    gate();
    let key = vec![5u8; 32];
    let a = core::encrypt_bytes(key.clone(), 1, b"same".to_vec()).unwrap();
    let b = core::encrypt_bytes(key.clone(), 1, b"same".to_vec()).unwrap();
    assert_ne!(a, b, "a fresh nonce prefix per file");
    assert_eq!(core::decrypt_bytes(key, 1, a).unwrap(), b"same");
}

#[test]
fn malformed_inputs_are_refused_by_name() {
    assert!(matches!(
        core::decrypt_bytes(vec![0; 31], 1, vec![]),
        Err(E::InvalidKey { got: 31 })
    ));
    assert!(matches!(
        core::encrypt_bytes_derand(vec![0; 32], 0, vec![0; 19], vec![]),
        Err(E::NoSuiteNamed)
    ));
    assert!(matches!(
        core::decrypt_bytes(vec![0; 32], 0, vec![]),
        Err(E::NoSuiteNamed)
    ));
    let d = dir("malformed");
    let p = d.join("f");
    std::fs::write(&p, b"x").unwrap();
    assert!(matches!(
        block_on(core::decrypt_file(
            path_str(&p),
            path_str(&p),
            vec![0; 32],
            1
        )),
        Err(E::Io { .. })
    ));
    assert!(matches!(
        block_on(core::decrypt_file(
            path_str(&d.join("missing")),
            path_str(&p),
            vec![0; 32],
            1
        )),
        Err(E::Io { .. })
    ));
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_frame_surrounds_the_sealed_stream_and_nothing_else_changes() {
    gate();
    let d = dir("frame");
    let plain = d.join("p");
    let out = d.join("o");
    std::fs::write(&plain, vec![9u8; 70_000]).unwrap();
    let head = b"--b\r\nContent-Disposition: form-data; name=\"file\"\r\n\r\n".to_vec();
    let tail = b"\r\n--b--\r\n".to_vec();
    let key = vec![3u8; 32];
    let sealed = block_on(core::encrypt_file(
        path_str(&plain),
        path_str(&out),
        key.clone(),
        1,
        Some(core::FileFrame {
            head: head.clone(),
            tail: tail.clone(),
        }),
    ))
    .unwrap();
    let bytes = std::fs::read(&out).unwrap();
    assert_eq!(
        bytes.len() as u64,
        head.len() as u64 + sealed.sealed_bytes + tail.len() as u64
    );
    assert_eq!(&bytes[..head.len()], &head[..]);
    assert_eq!(&bytes[bytes.len() - tail.len()..], &tail[..]);
    let inner = bytes[head.len()..bytes.len() - tail.len()].to_vec();
    assert_eq!(
        core::decrypt_bytes(key, 1, inner).unwrap(),
        vec![9u8; 70_000]
    );
    std::fs::remove_dir_all(&d).unwrap();
}
