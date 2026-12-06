//! `tests/vectors/ratchet.json`, recomputed by a second implementation.
//!
//! The file is one scripted conversation written by the TypeScript the app runs
//! (`tests/specs/ratchet-vectors.test.ts`). Here the two parties are played again
//! from `setup` and each step's recorded fresh keys and draws, with this crate's
//! primitives, composed from the protocol: the root turn (HKDF over
//! `LP(dh_out) ∥ LP(kem_ss)`, salt RK, three outputs RK' ∥ CK ∥ next header key), the chain step (HMAC-SHA256, 0x01 the message key, 0x02 the next
//! chain key, the Double Ratchet's constants), the AEAD material (HKDF of the message key,
//! "anchat-msg-aead-v2", key ∥ nonce), the first header keys from RK₀ and the
//! try-both-keys turn detector, the skipped-key buffer with replay refusal and state that moves only after the body authenticates. Every
//! sealed header and body is rebuilt byte for byte; every delivery is opened and the
//! receiver's state after it compared with the file.

mod common;
use common::ratchet_header::{decode, encode, Header};
use common::*;
use serde_json::Value;

const ROOT_LABEL: &[u8] = b"anchat-root-ratchet-v2";
const AEAD_LABEL: &[u8] = b"anchat-msg-aead-v2";
const MAX_SKIP_CHAINS: usize = 5;

#[derive(Clone)]
struct Keys {
    x_secret: Vec<u8>,
    x_pub: Vec<u8>,
    seed: Vec<u8>,
    mlkem_pub: Vec<u8>,
}

fn keys(v: &Value) -> Keys {
    let (x_secret, seed) = (hx(v, "x25519_secret"), hx(v, "mlkem_seed"));
    Keys { x_pub: x25519_pub(&x_secret), mlkem_pub: mlkem_pub(&seed), x_secret, seed }
}

#[derive(Clone)]
struct SendChain { ck: Vec<u8>, n: u32, hk: Vec<u8>, kem_ct: Vec<u8>, pn: u32 }
#[derive(Clone)]
struct RecvChain { id: String, ck: Vec<u8>, n: u32, hk: Vec<u8> }

#[derive(Clone)]
struct Party {
    device_id: String,
    root: Vec<u8>,
    keys: Option<Keys>,
    peer: Option<(Vec<u8>, Vec<u8>)>,
    send: Option<SendChain>,
    next_send_hk: Vec<u8>,
    recv: Option<RecvChain>,
    next_recv_hk: Vec<u8>,
    retired: Vec<(String, Vec<u8>)>,
    skipped: Vec<(String, u32, Vec<u8>)>,
    pending_pn: u32,
}

/// The root turn: (RK', CK, next header key).
fn root_turn(rk: &[u8], dh: &[u8], ss: &[u8]) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let m = hkdf(&cat(&[&lp(dh), &lp(ss)]), rk, ROOT_LABEL, 96);
    (m[..32].to_vec(), m[32..64].to_vec(), m[64..].to_vec())
}

/// The chain step: (message key, next chain key).
fn step(ck: &[u8]) -> (Vec<u8>, Vec<u8>) {
    (hmac(ck, &[0x01]), hmac(ck, &[0x02]))
}

/// (aead key, 24-byte nonce) from a message key.
fn aead(mk: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let m = hkdf(mk, &[], AEAD_LABEL, 56);
    (m[..32].to_vec(), m[32..].to_vec())
}

fn open_body(mk: &[u8], body: &[u8]) -> Option<Vec<u8>> {
    let (k, n) = aead(mk);
    open(&k, &n, body)
}

/// One send, checked against everything the step pins. Returns (header, body).
fn send(p: &mut Party, s: &Value, chains: &mut u64) -> (Vec<u8>, Vec<u8>) {
    let (e, idx) = (&s["expect"], s["index"].as_u64().unwrap());
    let what = |k: &str| format!("send #{idx}: {k}");
    let turn = p.send.is_none();
    assert_eq!(e["turn"].as_bool(), Some(turn), "{}", what("turn"));
    let dr = draws(s);
    if turn {
        assert_eq!(dr.iter().map(|d| d.0.as_str()).collect::<Vec<_>>(), ["mlkem_m", "nonce24"], "{}", what("draws"));
        let fresh = keys(&s["fresh_keys"]);
        let (peer_x, peer_kem) = p.peer.clone().expect("a turn needs the peer's ratchet keys");
        let dh = agree("ratchet DH", &fresh.x_secret, &peer_x);
        let (ct, ss) = encaps(&peer_kem, &dr[0].1);
        let (rk, ck, nhk) = root_turn(&p.root, &dh, &ss);
        assert_eq!(hex(&dh), st(e, "dh_out"), "{}", what("dh_out"));
        assert_eq!(hex(&ss), st(e, "kem_ss"), "{}", what("kem_ss"));
        assert_eq!(hex(&sha256(&ct)), st(e, "kem_ct_sha256"), "{}", what("kem_ct_sha256"));
        assert_eq!(hex(&p.root), st(e, "root_key_before"), "{}", what("root_key_before"));
        assert_eq!(hex(&rk), st(e, "root_key_after"), "{}", what("root_key_after"));
        assert_eq!(hex(&nhk), st(e, "next_header_key"), "{}", what("next_header_key"));
        p.send = Some(SendChain { ck, n: 0, hk: p.next_send_hk.clone(), kem_ct: ct, pn: p.pending_pn });
        p.next_send_hk = nhk;
        p.root = rk;
        p.keys = Some(fresh);
        *chains += 1;
    } else {
        assert!(s["fresh_keys"].is_null(), "{}", what("no fresh keys on a continuation"));
        assert_eq!(dr.iter().map(|d| d.0.as_str()).collect::<Vec<_>>(), ["nonce24"], "{}", what("draws"));
    }
    let ours = p.keys.clone().expect("a sending chain has its ratchet keys");
    let ch = p.send.as_mut().unwrap();
    let (mk, next) = step(&ch.ck);
    let (ak, an) = aead(&mk);
    assert_eq!(e["chain"].as_u64(), Some(*chains - 1), "{}", what("chain"));
    assert_eq!(e["number"].as_u64(), Some(ch.n as u64), "{}", what("number"));
    for (k, v) in [("chain_key", &ch.ck), ("message_key", &mk), ("aead_key", &ak), ("aead_nonce", &an), ("chain_key_next", &next), ("header_key", &ch.hk)] {
        assert_eq!(hex(v), st(e, k), "{}", what(k));
    }
    let hd = Header {
        suite: 1,
        ratchet_pub: ours.x_pub.clone(),
        mlkem_pub: ours.mlkem_pub.clone(),
        kem_ct: ch.kem_ct.clone(),
        pn: ch.pn,
        n: ch.n,
        device_id: p.device_id.clone(),
    };
    let eh = &e["header"];
    assert_eq!(eh["suite"].as_u64(), Some(1), "{}", what("header.suite"));
    assert_eq!(st(eh, "ratchet_public"), hex(&hd.ratchet_pub), "{}", what("header.ratchet_public"));
    assert_eq!(st(eh, "mlkem_ratchet_public_sha256"), hex(&sha256(&hd.mlkem_pub)), "{}", what("header.mlkem"));
    assert_eq!(st(eh, "kem_ciphertext_sha256"), hex(&sha256(&hd.kem_ct)), "{}", what("header.kem_ct"));
    assert_eq!(eh["previous_chain_length"].as_u64(), Some(hd.pn as u64), "{}", what("header.PN"));
    assert_eq!(eh["message_number"].as_u64(), Some(hd.n as u64), "{}", what("header.N"));
    assert_eq!(st(eh, "sender_device_id"), hd.device_id, "{}", what("header.sender_device_id"));
    let header = seal_with_nonce(&ch.hk, &dr[dr.len() - 1].1, &encode(&hd));
    assert_eq!(hex(&header), st(s, "header"), "{}", what("sealed header"));
    let body = seal(&ak, &an, st(s, "text").as_bytes());
    assert_eq!(hex(&body), st(s, "body"), "{}", what("sealed body"));
    ch.ck = next;
    ch.n += 1;
    (header, body)
}

/// Keys n..to (exclusive) of a chain, kept; returns the chain key at `to`.
fn walk(p: &mut Party, id: &str, mut ck: Vec<u8>, from: u32, to: u32) -> Vec<u8> {
    for n in from..to {
        let (mk, next) = step(&ck);
        p.skipped.push((id.to_string(), n, mk));
        ck = next;
    }
    ck
}

/// A key from the buffer: taken once, a second read is a replay.
fn from_buffer(p: &mut Party, id: &str, n: u32, body: &[u8]) -> Result<Vec<u8>, &'static str> {
    let at = p.skipped.iter().position(|(c, m, _)| c == id && *m == n).ok_or("replayed")?;
    let plain = open_body(&p.skipped[at].2, body).ok_or("bad-body")?;
    p.skipped.remove(at);
    Ok(plain)
}

/// One delivery on a COPY of the receiver's state: (plaintext, turned).
fn receive(p: &mut Party, header: &[u8], body: &[u8]) -> Result<(Vec<u8>, bool), &'static str> {
    // Try both keys: the current chain's, the next (a turn), then retired ones.
    let mut cands: Vec<(&str, Vec<u8>, String)> = Vec::new();
    if let Some(r) = &p.recv { cands.push(("current", r.hk.clone(), r.id.clone())); }
    cands.push(("turn", p.next_recv_hk.clone(), String::new()));
    for (id, hk) in &p.retired { cands.push(("retired", hk.clone(), id.clone())); }
    let (kind, plain, id) = cands
        .into_iter()
        .find_map(|(k, hk, id)| open_with_nonce(&hk, header).map(|pl| (k, pl, id)))
        .ok_or("unknown-header")?;
    let hd = decode(&plain);
    assert_eq!(hd.suite, 1, "the session's suite");
    if kind == "retired" {
        return from_buffer(p, &id, hd.n, body).map(|pl| (pl, false));
    }
    let turned = kind == "turn" && p.recv.is_some();
    if kind == "turn" {
        if let Some(old) = p.recv.clone() {
            if hd.pn > old.n {
                // The old chain owes every message up to PN - 1: keep them all.
                walk(p, &old.id, old.ck.clone(), old.n, hd.pn);
            }
        }
        let ours = p.keys.clone().expect("a turn needs our ratchet keys");
        let dh = agree("ratchet DH", &ours.x_secret, &hd.ratchet_pub);
        let ss = decaps(&hd.kem_ct, &ours.seed);
        let (rk, ck, nhk) = root_turn(&p.root, &dh, &ss);
        if let Some(old) = p.recv.take() {
            p.retired.insert(0, (old.id, old.hk));
            p.retired.truncate(MAX_SKIP_CHAINS);
        }
        p.recv = Some(RecvChain { id: hex(&hd.ratchet_pub), ck, n: 0, hk: p.next_recv_hk.clone() });
        p.next_recv_hk = nhk;
        p.root = rk;
        p.keys = None;
        p.peer = Some((hd.ratchet_pub.clone(), hd.mlkem_pub.clone()));
        p.pending_pn = p.send.take().map_or(0, |s| s.n);
    }
    let r = p.recv.clone().unwrap();
    if hd.n < r.n {
        return from_buffer(p, &r.id, hd.n, body).map(|pl| (pl, turned));
    }
    let ck = walk(p, &r.id, r.ck.clone(), r.n, hd.n);
    let (mk, next) = step(&ck);
    let plain = open_body(&mk, body).ok_or("bad-body")?;
    p.recv = Some(RecvChain { ck: next, n: hd.n + 1, ..r });
    Ok((plain, turned))
}

fn skipped_json(p: &Party) -> Vec<Value> {
    p.skipped
        .iter()
        .map(|(c, n, k)| serde_json::json!({ "chain_id": c, "message_number": n, "message_key": hex(k) }))
        .collect()
}

#[test]
fn the_scripted_conversation_alice_and_bob() {
    let v = vectors("ratchet.json");
    let setup = &v["setup"];
    let rk0 = hx(setup, "root_key");
    let (i2r, r2i) = (hkdf(&rk0, &[], b"anchat-hk-init-i2r-v2", 32), hkdf(&rk0, &[], b"anchat-hk-init-r2i-v2", 32));
    assert_eq!(hex(&i2r), st(setup, "header_key_i2r"), "setup: header_key_i2r");
    assert_eq!(hex(&r2i), st(setup, "header_key_r2i"), "setup: header_key_r2i");
    let party = |who: &str, s_hk: &[u8], r_hk: &[u8]| Party {
        device_id: st(&setup[who], "device_id"),
        root: rk0.clone(),
        keys: Some(keys(&setup[who]["initial_ratchet"])),
        peer: None,
        send: None,
        next_send_hk: s_hk.to_vec(),
        recv: None,
        next_recv_hk: r_hk.to_vec(),
        retired: vec![],
        skipped: vec![],
        pending_pn: 0,
    };
    let mut alice = party("alice", &i2r, &r2i);
    let mut bob = party("bob", &r2i, &i2r);
    // The initiator starts knowing the responder's first ratchet keys.
    let b0 = bob.keys.clone().unwrap();
    alice.peer = Some((b0.x_pub, b0.mlkem_pub));

    let mut sent: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    let mut chains = 0u64;
    let mut outcomes = Vec::new();
    for (at, s) in v["steps"].as_array().unwrap().iter().enumerate() {
        let who = st(s, if s["op"] == "send" { "from" } else { "to" });
        let p = if who == "alice" { &mut alice } else { &mut bob };
        if s["op"] == "send" {
            assert_eq!(s["index"].as_u64(), Some(sent.len() as u64 + 1), "step {at}: index");
            sent.push(send(p, s, &mut chains));
            continue;
        }
        let msg = s["message"].as_u64().unwrap() as usize;
        let what = format!("step {at}: deliver #{msg} to {who}");
        let (header, mut body) = sent[msg - 1].clone();
        if s["tamper_body"].as_bool().unwrap() {
            *body.last_mut().unwrap() ^= 1;
        }
        let e = &s["expect"];
        let mut work = p.clone();
        match receive(&mut work, &header, &body) {
            Ok((plain, turned)) => {
                *p = work;
                assert_eq!(st(e, "result"), "ok", "{what}");
                assert_eq!(hex(&plain), st(e, "plaintext"), "{what}: plaintext");
                assert_eq!(String::from_utf8(plain).unwrap(), st(e, "text"), "{what}: text");
                assert_eq!(e["turned"].as_bool(), Some(turned), "{what}: turned");
                let r = p.recv.as_ref().unwrap();
                assert_eq!(e["receive_number"].as_u64(), Some(r.n as u64), "{what}: receive_number");
                assert_eq!(hex(&r.ck), st(e, "receive_chain_key"), "{what}: receive_chain_key");
                assert_eq!(hex(&p.root), st(e, "root_key"), "{what}: root_key");
            }
            // A refusal leaves the state the receiver had.
            Err(reason) => assert_eq!(reason, st(e, "result"), "{what}: refusal"),
        }
        assert_eq!(Value::Array(skipped_json(p)), e["skipped"], "{what}: skipped keys");
        outcomes.push(st(e, "result"));
    }
    assert_eq!(sent.len(), 9, "nine sends");
    assert!(outcomes.contains(&"bad-body".to_string()) && outcomes.contains(&"replayed".to_string()));
}
