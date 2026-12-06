#!/usr/bin/env node
/**
 * Writes tests/vectors/crypto-core.json: the known answers of the native crypto
 * core. The vectors are the contract: Jest runs them against the
 * Rust crate through its Node binding, `cargo test` runs the same file against
 * the crate directly.
 *
 * Every answer comes from somewhere OTHER than the crate under test:
 *   - RFC 7748, RFC 8032, RFC 5869, RFC 4231, RFC 9106: the published values,
 *     cross-checked below against node:crypto / OpenSSL before they are written;
 *   - NIST ACVP (FIPS 203 ML-KEM-768 keyGen, encapsulation, decapsulation incl.
 *     the implicit-rejection cases): the `internalProjection.json` of
 *     usnistgov/ACVP-Server, passed with --acvp-dir;
 *   - tweetnacl (secretbox, ed25519, x25519), @noble/post-quantum (the ML-KEM
 *     keygen the app runs today), node:crypto (SHA-2, HMAC, HKDF) and the
 *     `openssl kdf` Argon2id, @scure/bip39 (the BIP-39 seed's PBKDF2)
 *     (react-native-quick-crypto's Argon2 is OpenSSL's).
 *
 * AES-GCM left the core with the attachment envelope; the file
 * format's vectors are tests/scripts/crypto-core-stream-vectors.mjs.
 *
 * Deterministic: inputs are derived from fixed labels, so a rerun rewrites the
 * same bytes.
 *
 *   pnpm crypto-core:vectors -- --acvp-dir <dir holding keyGen.json and encapDecap.json>
 */

import {
  createHash,
  createHmac,
  generateKeyPairSync,
  hkdfSync,
  pbkdf2Sync,
  scryptSync,
  sign as nodeSign,
} from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { scrypt as nobleScrypt } from "@noble/hashes/scrypt";
import { mnemonicToSeedSync } from "@scure/bip39";
import nacl from "tweetnacl";

// This file lives in the tests package: the reference implementations it compares
// the core with (tweetnacl, @noble) are that package's dependencies, not the app's.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hex = b => Buffer.from(b).toString("hex");
const unhex = h => new Uint8Array(Buffer.from(h, "hex"));
const sha256 = b => createHash("sha256").update(b).digest();

const argIdx = process.argv.indexOf("--acvp-dir");
if (argIdx < 0) throw new Error("--acvp-dir <dir> is required (keyGen.json, encapDecap.json)");
const ACVP = process.argv[argIdx + 1];

/** A deterministic byte string for a label: SHA-256 chained, never random. */
function det(label, n) {
  const out = [];
  let block = sha256(Buffer.from(label));
  while (out.length * 32 < n) {
    out.push(block);
    block = sha256(block);
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, n));
}

function assertEq(a, b, what) {
  if (hex(a) !== hex(b))
    throw new Error(`generator cross-check failed: ${what}\n${hex(a)}\n${hex(b)}`);
}

// --- X25519 ---------------------------------------------------------------
const x25519 = [];
{
  // RFC 7748 §5.2
  const rfc = [
    {
      name: "RFC 7748 5.2 vector 1",
      secret: "a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4",
      public: "e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c",
      shared: "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552",
    },
    {
      name: "RFC 7748 5.2 vector 2",
      secret: "4b66e9d4d1b4673c5ad22691957d6af5c11b6421e0ea01d42ca4169e7918ba0d",
      public: "e5210f12786811d3f4b7959d0538ae2c31dbe7106fc03c3efc4cd549c715a493",
      shared: "95cbde9476e8907d7aade45cb4b873f88b595a68799fa152e6f8f7647aac7957",
    },
    {
      name: "RFC 7748 6.1 Alice secret, Bob public",
      secret: "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
      public: "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
      shared: "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742",
    },
    {
      name: "a low-order point yields all zeros (raw, as tweetnacl returns it)",
      secret: hex(det("x25519-low-order", 32)),
      public: "0000000000000000000000000000000000000000000000000000000000000000",
      shared: "0000000000000000000000000000000000000000000000000000000000000000",
    },
  ];
  for (const v of rfc) {
    assertEq(nacl.scalarMult(unhex(v.secret), unhex(v.public)), unhex(v.shared), v.name);
    x25519.push({ ...v, derived_public: hex(nacl.scalarMult.base(unhex(v.secret))) });
  }
  for (const label of ["a", "b", "c", "d"]) {
    const secret = det(`x25519-${label}`, 32);
    const peer = nacl.scalarMult.base(det(`x25519-peer-${label}`, 32));
    x25519.push({
      name: `tweetnacl ${label}`,
      secret: hex(secret),
      public: hex(peer),
      shared: hex(nacl.scalarMult(secret, peer)),
      derived_public: hex(nacl.scalarMult.base(secret)),
    });
  }
}

// --- Ed25519 --------------------------------------------------------------
const ed25519 = [];
{
  const rfc = [
    {
      name: "RFC 8032 7.1 TEST 1 (empty message)",
      seed: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      public: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      message: "",
      signature:
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    },
    {
      name: "RFC 8032 7.1 TEST 2 (one byte)",
      seed: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
      public: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
      message: "72",
      signature:
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    },
    {
      name: "RFC 8032 7.1 TEST 3 (two bytes)",
      seed: "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
      public: "",
      message: "af82",
      signature:
        "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
    },
  ];
  for (const v of rfc) {
    const kp = nacl.sign.keyPair.fromSeed(unhex(v.seed));
    // RFC 8032 TEST 3's public key as published; tweetnacl must derive it.
    v.public = hex(kp.publicKey);
    assertEq(nacl.sign.detached(unhex(v.message), kp.secretKey), unhex(v.signature), v.name);
    ed25519.push(v);
  }
  for (const [label, len] of [
    ["a", 0],
    ["b", 33],
    ["c", 1000],
  ]) {
    const seed = det(`ed25519-${label}`, 32);
    const kp = nacl.sign.keyPair.fromSeed(seed);
    const message = det(`ed25519-msg-${label}`, len);
    ed25519.push({
      name: `tweetnacl ${label} (${len} byte message)`,
      seed: hex(seed),
      public: hex(kp.publicKey),
      message: hex(message),
      signature: hex(nacl.sign.detached(message, kp.secretKey)),
    });
  }
}

// --- ML-KEM-768 -----------------------------------------------------------
const mlkem768 = {
  acvp_keygen: [],
  acvp_encapsulation: [],
  acvp_decapsulation: [],
  noble_keygen: [],
};
{
  const kg = JSON.parse(readFileSync(join(ACVP, "keyGen.json"), "utf8"));
  const group = kg.testGroups.find(g => g.parameterSet === "ML-KEM-768");
  for (const t of group.tests.slice(0, 3)) {
    // FIPS 203: the 64-byte seed is d || z.
    const seed = unhex(t.d + t.z);
    const noble = ml_kem768.keygen(seed);
    assertEq(noble.publicKey, unhex(t.ek), `acvp keygen ${t.tcId} noble ek`);
    assertEq(noble.secretKey, unhex(t.dk), `acvp keygen ${t.tcId} noble dk`);
    mlkem768.acvp_keygen.push({
      name: `ACVP keyGen tcId ${t.tcId}`,
      seed: hex(seed),
      ek: t.ek.toLowerCase(),
      dk: t.dk.toLowerCase(),
    });
  }
  const ed = JSON.parse(readFileSync(join(ACVP, "encapDecap.json"), "utf8"));
  const enc = ed.testGroups.find(
    g => g.parameterSet === "ML-KEM-768" && g.function === "encapsulation",
  );
  for (const t of enc.tests.slice(0, 3)) {
    const noble = ml_kem768.encapsulate(unhex(t.ek), unhex(t.m));
    assertEq(noble.cipherText, unhex(t.c), `acvp encaps ${t.tcId} noble c`);
    assertEq(noble.sharedSecret, unhex(t.k), `acvp encaps ${t.tcId} noble k`);
    mlkem768.acvp_encapsulation.push({
      name: `ACVP encapsulation tcId ${t.tcId}`,
      ek: t.ek.toLowerCase(),
      m: t.m.toLowerCase(),
      c: t.c.toLowerCase(),
      k: t.k.toLowerCase(),
    });
  }
  const dec = ed.testGroups.find(
    g => g.parameterSet === "ML-KEM-768" && g.function === "decapsulation",
  );
  for (const t of dec.tests.slice(0, 6)) {
    mlkem768.acvp_decapsulation.push({
      name: `ACVP decapsulation tcId ${t.tcId} (${t.reason})`,
      dk: t.dk.toLowerCase(),
      c: t.c.toLowerCase(),
      k: t.k.toLowerCase(),
    });
  }
  // Today's keygen, byte for byte: the app derives every prekey public key from
  // its 64-byte seed with @noble/post-quantum. Full keys are NOT stored (1184 +
  // 2400 bytes each); their SHA-256 is, and Jest also compares the live noble
  // output against the core for many fresh seeds.
  for (const label of ["a", "b", "c", "d", "e"]) {
    const seed = det(`mlkem-seed-${label}`, 64);
    const m = det(`mlkem-m-${label}`, 32);
    const kp = ml_kem768.keygen(seed);
    const e = ml_kem768.encapsulate(kp.publicKey, m);
    mlkem768.noble_keygen.push({
      name: `noble ${label}`,
      seed: hex(seed),
      public_key_sha256: hex(sha256(kp.publicKey)),
      secret_key_sha256: hex(sha256(kp.secretKey)),
      public_key_prefix: hex(kp.publicKey.subarray(0, 32)),
      m: hex(m),
      ciphertext_sha256: hex(sha256(e.cipherText)),
      shared_secret: hex(e.sharedSecret),
    });
  }
}

// --- secretbox (tweetnacl) -------------------------------------------------
const secretbox = [];
for (const [label, len] of [
  ["empty", 0],
  ["short", 5],
  ["prekey", 96],
  ["long", 131],
]) {
  const key = det(`secretbox-key-${label}`, 32);
  const nonce = det(`secretbox-nonce-${label}`, 24);
  const message = det(`secretbox-msg-${label}`, len);
  secretbox.push({
    name: label,
    key: hex(key),
    nonce: hex(nonce),
    message: hex(message),
    box: hex(nacl.secretbox(message, nonce, key)),
  });
}

// --- the local sealed blob (secretStore.ts) --------------------
// base64-less raw layout: suite(1) || nonce(24) || secretbox( suite(1) || data ),
// built here exactly as secretStore.ts's `sealBytes` builds it, with tweetnacl and
// a fixed nonce. The core must produce and open these bytes.
const localBlob = [];
for (const [label, suite, len] of [
  ["a prekey's two halves", 1, 96],
  ["an archive key", 1, 32],
  ["empty data", 1, 0],
  ["a session state", 1, 700],
  ["suite 7 (the core does not judge which suites exist)", 7, 5],
]) {
  const key = det(`blob-key-${label}`, 32);
  const nonce = det(`blob-nonce-${label}`, 24);
  const data = det(`blob-data-${label}`, len);
  const inner = new Uint8Array(1 + len);
  inner[0] = suite;
  inner.set(data, 1);
  const box = nacl.secretbox(inner, nonce, key);
  const blob = new Uint8Array(1 + 24 + box.length);
  blob[0] = suite;
  blob.set(nonce, 1);
  blob.set(box, 25);
  localBlob.push({
    name: label,
    wrap_key: hex(key),
    suite,
    nonce: hex(nonce),
    data: hex(data),
    blob: hex(blob),
  });
}

// --- P-256 verification (OpenSSL signs) ------------------------------------
// ECDSA signatures are randomized, so this section is made ONCE and kept: a rerun
// reuses what the file already holds (pass --new-p256 to draw fresh keys).
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const derInt = n => {
  let b = Buffer.from(n.toString(16).padStart(64, "0"), "hex");
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return Buffer.concat([Buffer.from([0x02, b.length]), b]);
};
const derSig = (r, sv) => {
  const body = Buffer.concat([derInt(r), derInt(sv)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};
const rawSig = (r, sv) =>
  Buffer.from(r.toString(16).padStart(64, "0") + sv.toString(16).padStart(64, "0"), "hex");
let p256 = [];
{
  const outFile = join(ROOT, "tests/vectors/crypto-core.json");
  let kept = null;
  try {
    kept = JSON.parse(readFileSync(outFile, "utf8")).p256;
  } catch {
    kept = null;
  }
  if (kept && !process.argv.includes("--new-p256")) {
    p256 = kept;
  } else {
    for (const label of ["a", "b", "c"]) {
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const jwk = publicKey.export({ format: "jwk" });
      const sec1 = Buffer.concat([
        Buffer.from([4]),
        Buffer.from(jwk.x, "base64url"),
        Buffer.from(jwk.y, "base64url"),
      ]);
      const message = det(`p256-message-${label}`, 40 + label.charCodeAt(0));
      const hash = sha256(message);
      const raw = nodeSign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" });
      const r = BigInt("0x" + raw.subarray(0, 32).toString("hex"));
      const sv = BigInt("0x" + raw.subarray(32).toString("hex"));
      const base = { public_key: hex(sec1), hash: hex(hash) };
      p256.push({
        name: `${label}: a signature as the platforms make it`,
        ...base,
        signature_raw: hex(raw),
        signature_der: hex(derSig(r, sv)),
        valid: true,
      });
      p256.push({
        name: `${label}: the high-S twin of that signature is accepted (signers do not normalize)`,
        ...base,
        signature_raw: hex(rawSig(r, P256_N - sv)),
        signature_der: hex(derSig(r, P256_N - sv)),
        valid: true,
      });
      p256.push({
        name: `${label}: another digest`,
        public_key: base.public_key,
        hash: hex(sha256(det(`p256-other-${label}`, 8))),
        signature_raw: hex(raw),
        signature_der: hex(derSig(r, sv)),
        valid: false,
      });
      const off = Buffer.from(sec1);
      off[64] ^= 1;
      p256.push({
        name: `${label}: a point that is not on the curve`,
        public_key: hex(off),
        hash: base.hash,
        signature_raw: hex(raw),
        signature_der: hex(derSig(r, sv)),
        valid: false,
      });
      p256.push({
        name: `${label}: r = 0`,
        ...base,
        signature_raw: hex(rawSig(0n, sv)),
        signature_der: hex(Buffer.from("3006020100020101", "hex")),
        valid: false,
      });
    }
  }
}

// --- scrypt (RFC 7914 §12, and the wallet SDK's own parameters) --------------
// Each answer is checked against OpenSSL (node:crypto) AND @noble/hashes' scrypt,
// two implementations that are not the crate, before it is written. The first four
// are RFC 7914's published values.
const scrypt = [];
{
  const rfc = [
    [
      "RFC 7914 12 vector 1",
      "",
      "",
      16,
      1,
      1,
      64,
      "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906",
    ],
    [
      "RFC 7914 12 vector 2",
      "password",
      "NaCl",
      1024,
      8,
      16,
      64,
      "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640",
    ],
    [
      "RFC 7914 12 vector 3",
      "pleaseletmein",
      "SodiumChloride",
      16384,
      8,
      1,
      64,
      "7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887",
    ],
    [
      "RFC 7914 12 vector 4 (1 GiB: cargo test --ignored)",
      "pleaseletmein",
      "SodiumChloride",
      1048576,
      8,
      1,
      64,
      "2101cb9b6a511aaeaddbbe09cf70f881ec568d574a2ffd4dabe5ee9820adaa478e56fd8f4ba5d09ffa1c6d927c40f4c337304049e8a952fbcbf45c6fa77a41a4",
    ],
  ];
  const own = [
    // @rootwallet-io/root-core DEFAULT_SCRYPT_PARAMS: N = 2^18, r = 8, p = 1, a 32-byte key, a 32-byte salt.
    [
      "the wallet SDK's parameters (N=2^18, r=8, p=1, 256 MiB)",
      "correct horse battery staple",
      hex(det("scrypt-salt-sdk", 32)),
      262144,
      8,
      1,
      32,
      null,
    ],
    [
      "a vault at the SDK's floor (N=2^12)",
      "hunter2",
      hex(det("scrypt-salt-floor", 32)),
      4096,
      8,
      1,
      32,
      null,
    ],
    ["parallelism above one", "pw", hex(det("scrypt-salt-p", 16)), 1024, 4, 3, 48, null],
  ];
  for (const [name, pw, salt, N, r, p, len, expected] of [...rfc, ...own]) {
    const isHexSalt = own.some(o => o[0] === name);
    const saltBytes = isHexSalt ? Buffer.from(salt, "hex") : Buffer.from(salt);
    const pwBytes = Buffer.from(pw);
    const slow = N >= 1048576;
    const viaOpenSsl = scryptSync(pwBytes, saltBytes, len, {
      N,
      r,
      p,
      maxmem: 2 * 1024 * 1024 * 1024,
    }).toString("hex");
    if (expected && viaOpenSsl !== expected)
      throw new Error(`generator cross-check failed: ${name} (OpenSSL vs RFC)`);
    if (!slow) {
      const viaNoble = hex(
        nobleScrypt(pwBytes, saltBytes, { N, r, p, dkLen: len, maxmem: 1 << 30 }),
      );
      if (viaNoble !== viaOpenSsl)
        throw new Error(`generator cross-check failed: ${name} (noble vs OpenSSL)`);
    }
    scrypt.push({
      name,
      password: hex(pwBytes),
      salt: hex(saltBytes),
      n: N,
      r,
      p,
      length: len,
      dk: viaOpenSsl,
      slow,
    });
  }
}

// --- PBKDF2-HMAC-SHA512 (RFC 8018; the BIP-39 seed) -----------------------------
// RFC 6070's inputs ("password", "salt") with the SHA-512 answers published for
// them (c = 1 and 4096; RFC 8018 itself has no SHA-512 vectors), more cases of
// our own, and the BIP-39 reference vectors (trezor/python-mnemonic, passphrase
// "TREZOR"). Every answer is computed by OpenSSL (node:crypto) and, for the
// seeds, checked against @scure/bip39 before it is written; the published ones
// are checked against what they publish. Phrase and passphrase are NFKD (BIP-39).
const pbkdf2Sha512 = [];
{
  const published = [
    [
      "RFC 6070 inputs, c=1",
      "password",
      "salt",
      1,
      64,
      "867f70cf1ade02cff3752599a3a53dc4af34c7a669815ae5d513554e1c8cf252c02d470a285a0501bad999bfe943c08f050235d7d68b1da55e63f73b60a57fce",
    ],
    ["RFC 6070 inputs, c=2", "password", "salt", 2, 64, null],
    [
      "RFC 6070 inputs, c=4096",
      "password",
      "salt",
      4096,
      64,
      "d197b1b33db0143e018b12f3d1d1479e6cdebdcc97c5c0f87f6902e072f457b5143f30602641b3d55cd335988cb36b84376060ecd532e039b742a239434af2d5",
    ],
    [
      "two blocks (a 100-byte output)",
      "passwordPASSWORDpassword",
      "saltSALTsaltSALTsaltSALTsaltSALTsalt",
      4096,
      100,
      null,
    ],
    ["a key longer than the SHA-512 block", "k".repeat(200), "salt", 3, 64, null],
  ];
  const bip39 = [
    [
      "BIP-39 vector: abandon ... about",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      "TREZOR",
      "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04",
    ],
    [
      "BIP-39 vector: legal winner ... yellow",
      "legal winner thank year wave sausage worth useful legal winner thank yellow",
      "TREZOR",
      null,
    ],
    [
      "BIP-39, the app's own (no passphrase)",
      "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
      "",
      null,
    ],
  ];
  for (const [name, pw, salt, c, len, expected] of published) {
    const dk = pbkdf2Sync(Buffer.from(pw), Buffer.from(salt), c, len, "sha512").toString("hex");
    if (expected && dk !== expected)
      throw new Error(`generator cross-check failed: ${name} (OpenSSL vs published)`);
    pbkdf2Sha512.push({
      name,
      password: hex(Buffer.from(pw)),
      salt: hex(Buffer.from(salt)),
      iterations: c,
      length: len,
      dk,
      mnemonic: null,
    });
  }
  for (const [name, phrase, passphrase, expected] of bip39) {
    const pw = Buffer.from(phrase.normalize("NFKD"));
    const salt = Buffer.from(("mnemonic" + passphrase).normalize("NFKD"));
    const dk = pbkdf2Sync(pw, salt, 2048, 64, "sha512").toString("hex");
    if (expected && dk !== expected)
      throw new Error(`generator cross-check failed: ${name} (OpenSSL vs BIP-39)`);
    if (hex(mnemonicToSeedSync(phrase, passphrase)) !== dk)
      throw new Error(`generator cross-check failed: ${name} (@scure/bip39 vs OpenSSL)`);
    pbkdf2Sha512.push({
      name,
      password: hex(pw),
      salt: hex(salt),
      iterations: 2048,
      length: 64,
      dk,
      mnemonic: phrase,
      passphrase,
    });
  }
}

// --- hashes, MACs, KDFs ---------------------------------------------------
const sha = [];
for (const [name, msg] of [
  ["empty", Buffer.alloc(0)],
  ["abc", Buffer.from("abc")],
  ["448-bit", Buffer.from("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")],
  ["1000 bytes", Buffer.from(det("sha-1000", 1000))],
]) {
  sha.push({
    name,
    message: msg.toString("hex"),
    sha256: createHash("sha256").update(msg).digest("hex"),
    sha512: createHash("sha512").update(msg).digest("hex"),
  });
}
assertEq(
  unhex(sha[1].sha256),
  unhex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
  "sha256(abc)",
);

const hmac = [];
for (const [name, key, data] of [
  ["RFC 4231 case 1", Buffer.alloc(20, 0x0b), Buffer.from("Hi There")],
  ["RFC 4231 case 2", Buffer.from("Jefe"), Buffer.from("what do ya want for nothing?")],
  [
    "RFC 4231 case 6 (key longer than the block)",
    Buffer.alloc(131, 0xaa),
    Buffer.from("Test Using Larger Than Block-Size Key - Hash Key First"),
  ],
  ["empty key and data", Buffer.alloc(0), Buffer.alloc(0)],
]) {
  hmac.push({
    name,
    key: key.toString("hex"),
    data: data.toString("hex"),
    sha256: createHmac("sha256", key).update(data).digest("hex"),
    sha512: createHmac("sha512", key).update(data).digest("hex"),
  });
}
assertEq(
  unhex(hmac[1].sha256),
  unhex("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"),
  "RFC 4231 case 2 sha256",
);

const hkdf = [];
{
  const cases = [
    [
      "RFC 5869 case 1",
      Buffer.alloc(22, 0x0b),
      Buffer.from("000102030405060708090a0b0c", "hex"),
      Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex"),
      42,
    ],
    [
      "RFC 5869 case 2 (80-byte inputs)",
      Buffer.from(Array.from({ length: 80 }, (_, i) => i)),
      Buffer.from(Array.from({ length: 80 }, (_, i) => 0x60 + i)),
      Buffer.from(Array.from({ length: 80 }, (_, i) => 0xb0 + i)),
      82,
    ],
    [
      "RFC 5869 case 3 (no salt, no info)",
      Buffer.alloc(22, 0x0b),
      Buffer.alloc(0),
      Buffer.alloc(0),
      42,
    ],
    [
      "info string, 32 bytes",
      Buffer.from(det("hkdf-ikm", 32)),
      Buffer.alloc(0),
      Buffer.from("anchat-recovery-vault-v2"),
      32,
    ],
    [
      "a long output",
      Buffer.from(det("hkdf-ikm-2", 32)),
      Buffer.from(det("hkdf-salt-2", 16)),
      Buffer.from("x"),
      255 * 32,
    ],
  ];
  for (const [name, ikm, salt, info, length] of cases) {
    hkdf.push({
      name,
      ikm: ikm.toString("hex"),
      salt: salt.toString("hex"),
      info: info.toString("hex"),
      length,
      okm: Buffer.from(hkdfSync("sha256", ikm, salt, info, length)).toString("hex"),
    });
  }
  assertEq(
    unhex(hkdf[0].okm),
    unhex("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"),
    "RFC 5869 case 1",
  );
}

// Argon2id through OpenSSL's `kdf` (react-native-quick-crypto runs the same code).
const argon2id = [];
{
  const run = (pw, salt, m, t, p, version, len) =>
    execFileSync("openssl", [
      "kdf",
      "-keylen",
      String(len),
      "-kdfopt",
      `hexpass:${hex(pw)}`,
      "-kdfopt",
      `hexsalt:${hex(salt)}`,
      "-kdfopt",
      `iter:${t}`,
      "-kdfopt",
      `memcost:${m}`,
      "-kdfopt",
      `lanes:${p}`,
      "-kdfopt",
      "threads:1",
      "-kdfopt",
      `version:${version}`,
      "-binary",
      "ARGON2ID",
    ]).toString("hex");
  for (const [name, m, t, p, version] of [
    ["small, one lane", 64, 1, 1, 19],
    ["small, four lanes", 32, 3, 4, 19],
    ["version 1.0", 64, 2, 1, 16],
    ["the recovery vault floor (64 MiB, 3 passes, 1 lane)", 65536, 3, 1, 19],
  ]) {
    const pw = Buffer.from(
      "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike",
    );
    const salt = det(`argon2-salt-${name}`, 16);
    argon2id.push({
      name,
      password: pw.toString("hex"),
      salt: hex(salt),
      memory_kib: m,
      passes: t,
      lanes: p,
      version,
      length: 32,
      tag: run(pw, salt, m, t, p, version, 32),
    });
  }
}

const out = {
  _about:
    "Known answers of the native crypto core. Generated by tests/scripts/crypto-core-vectors.mjs from RFCs, NIST ACVP and independent implementations; read by Jest (through the crate) and by cargo test. All values hex.",
  x25519,
  ed25519,
  mlkem768,
  secretbox,
  local_blob: localBlob,
  sha,
  hmac,
  hkdf,
  p256,
  scrypt,
  pbkdf2_sha512: pbkdf2Sha512,
  argon2id,
};
writeFileSync(join(ROOT, "tests/vectors/crypto-core.json"), JSON.stringify(out, null, 1) + "\n");
console.log("wrote tests/vectors/crypto-core.json");
