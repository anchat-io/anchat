#!/usr/bin/env node
/**
 * Writes tests/vectors/crypto-core-pin.json: the known answers of the App Lock
 * PIN's hardware binding (appLock/pinHardware.ts, native/crypto-core/src/pin.rs).
 *
 * Every answer comes from somewhere OTHER than the crate under test:
 *   - Argon2id: OpenSSL's `kdf` (as crypto-core-vectors.mjs does);
 *   - the scalar: @noble/curves' RFC 9380 `hash_to_field` over the P-256 order
 *     (expand_message_xmd, SHA-256, L = 48, DST "anchat-pin-scalar-v1");
 *   - the point, and the enclave's ECDH: @noble/curves' P-256;
 *   - the tags: node:crypto's HKDF-SHA256 (iOS) and HMAC-SHA256 (Android).
 *
 * `cargo test` (native/crypto-core/tests/vectors.rs) and Jest
 * (tests/specs/pin-hardware-binding.test.ts) run the same file against the core.
 * Deterministic: inputs are derived from fixed labels.
 *
 *   node tests/scripts/crypto-core-pin-vectors.mjs
 */

import { createHash, createHmac, hkdfSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { hash_to_field } from "@noble/curves/abstract/hash-to-curve";
import { p256 } from "@noble/curves/p256";
import { sha256 as nobleSha256 } from "@noble/hashes/sha256";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hex = b => Buffer.from(b).toString("hex");
const label = s => createHash("sha256").update(s).digest();

const DST = "anchat-pin-scalar-v1";
const TAG_INFO = "anchat-pin-tag-v1";
const N = p256.CURVE.n;
const M_KIB = 65_536;
const T = 3;
const P = 1;

function argon2id(pin, salt) {
  return execFileSync("openssl", [
    "kdf",
    "-keylen",
    "32",
    "-kdfopt",
    `hexpass:${hex(Buffer.from(pin, "utf8"))}`,
    "-kdfopt",
    `hexsalt:${hex(salt)}`,
    "-kdfopt",
    `iter:${T}`,
    "-kdfopt",
    `memcost:${M_KIB}`,
    "-kdfopt",
    `lanes:${P}`,
    "-kdfopt",
    "threads:1",
    "-kdfopt",
    "version:19",
    "-binary",
    "ARGON2ID",
  ]);
}

function scalarOf(k) {
  const [[s]] = hash_to_field(k, 1, { DST, p: N, m: 1, k: 128, expand: "xmd", hash: nobleSha256 });
  if (s === 0n) throw new Error("zero scalar");
  return Buffer.from(s.toString(16).padStart(64, "0"), "hex");
}

const scalar = [];
for (const name of ["one", "two", "three", "four"]) {
  const k = label(`anchat-pin-vector-scalar-${name}`);
  const s = scalarOf(k);
  scalar.push({
    name,
    pin_key: hex(k),
    scalar: hex(s),
    point: hex(p256.getPublicKey(s, false)),
  });
}

// The whole check, end to end, for both platforms.
const chain = [];
for (const [name, pin, kind, rootId] of [
  ["a 4-digit unlock PIN", "1234", "unlock", "root-vector-a"],
  ["a 6-digit duress PIN", "908172", "duress", "root-vector-b"],
]) {
  const salt = label(`anchat-pin-vector-salt-${name}`).subarray(0, 16);
  const k = argon2id(pin, salt);
  const s = scalarOf(k);
  const point = p256.getPublicKey(s, false);
  // A fixed stand-in for the enclave's key: its ECDH is the X coordinate of sk·P
  // (kSecKeyAlgorithmECDHKeyExchangeStandard).
  const enclaveKey = label(`anchat-pin-vector-enclave-${name}`);
  const shared = p256.getSharedSecret(enclaveKey, point, true).subarray(1);
  const info = Buffer.concat([Buffer.from(TAG_INFO), Buffer.from(rootId), Buffer.from(kind)]);
  const iosTag = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), info, 32));
  // A fixed stand-in for the Keystore's HMAC key.
  const keystoreKey = label(`anchat-pin-vector-keystore-${name}`);
  const androidTag = createHmac("sha256", keystoreKey).update(k).digest();
  chain.push({
    name,
    pin,
    kind,
    root_id: rootId,
    salt: hex(salt),
    m: M_KIB,
    t: T,
    p: P,
    pin_key: hex(k),
    scalar: hex(s),
    point: hex(point),
    enclave_private_key: hex(enclaveKey),
    ecdh_shared: hex(shared),
    tag_info: hex(info),
    ios_tag: hex(iosTag),
    keystore_hmac_key: hex(keystoreKey),
    android_tag: hex(androidTag),
  });
}

const out = {
  _about:
    "The App Lock PIN's hardware binding (pinHardware.ts, crypto-core pin.rs). Written by tests/scripts/crypto-core-pin-vectors.mjs from OpenSSL (Argon2id), @noble/curves (RFC 9380 hash_to_field over the P-256 order, the point, ECDH) and node:crypto (HKDF, HMAC); never from the core.",
  dst: DST,
  tag_info_label: TAG_INFO,
  scalar,
  chain,
};
writeFileSync(
  resolve(ROOT, "tests/vectors/crypto-core-pin.json"),
  `${JSON.stringify(out, null, 1)}\n`,
);
console.log("wrote tests/vectors/crypto-core-pin.json");
